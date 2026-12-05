import { createHash } from "node:crypto";
import { once } from "node:events";
import type { WecomMessageV1 } from "@agent-infra/platform-core";
import { afterEach, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import type { WecomActiveResultEvidenceReaderV1 } from "./active-result.js";
import {
	createWecomWebSocketV1,
	type WecomWebSocketMediaInputV1,
} from "./websocket.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanups.splice(0).reverse()) await close();
});
async function setup(
	options: {
		readonly instance?: string;
		readonly protocolWindowMs?: number;
		readonly readActiveResultEvidence?: WecomActiveResultEvidenceReaderV1;
		readonly receive?: (message: WecomMessageV1) => Promise<void>;
		readonly now?: () => Date;
		readonly isLocallyCurrent?: () => boolean;
		readonly isCurrent?: () => Promise<boolean>;
	} = {},
) {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (typeof address === "string" || !address) throw new Error("No address");
	const messages: WecomMessageV1[] = [];
	const states: string[] = [];
	const instance = options.instance ?? "1";
	let current = true;
	const adapter = createWecomWebSocketV1({
		configuration: {
			agentId: `agent-${instance}`,
			bindingReference: `binding-${instance}`,
			credentialVersion: "v1",
			botId: `bot-${instance}`,
			secret: "fixture-secret",
		},
		endpoint: `ws://127.0.0.1:${address.port}`,
		readActiveResultEvidence: options.readActiveResultEvidence,
		protocolWindowMs: options.protocolWindowMs,
		isCurrent: options.isCurrent ?? (async () => current),
		receive: async (message) => {
			messages.push(message);
			await options.receive?.(message);
		},
		protectReply: async (route) => JSON.stringify(route),
		revealReply: async (handle) => JSON.parse(handle),
		observe: (state) => states.push(state),
		...(options.now ? { now: options.now } : {}),
		...(options.isLocallyCurrent
			? { isLocallyCurrent: options.isLocallyCurrent }
			: {}),
	});
	cleanups.push(async () => {
		adapter.close();
		for (const socket of server.clients) socket.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const connected = once(server, "connection");
	await adapter.connect();
	const [socket] = (await connected) as [WebSocket];
	const [raw] = await once(socket, "message");
	const auth = JSON.parse(raw.toString());
	expect(auth.cmd).toBe("aibot_subscribe");
	const authenticate = async () => {
		socket.send(JSON.stringify({ headers: auth.headers, errcode: 0 }));
		await expect.poll(() => states).toContain("connected");
	};
	const push = (overrides = {}, requestId = "request-1", connection = socket) =>
		connection.send(
			JSON.stringify({
				cmd: "aibot_msg_callback",
				headers: { req_id: requestId },
				body: {
					aibotid: `bot-${instance}`,
					msgid: "event-1",
					chattype: "group",
					chatid: "group-1",
					from: { userid: "sender-1" },
					msgtype: "text",
					text: { content: "fixture question" },
					...overrides,
				},
			}),
		);
	return {
		adapter,
		server,
		socket,
		messages,
		states,
		authenticate,
		push,
		revoke: () => {
			current = false;
		},
	};
}
it("admits only authenticated text for the configured bot through the official SDK", async () => {
	const s = await setup();
	s.push();
	await s.authenticate();
	s.push({ aibotid: "other-bot" });
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	expect(s.messages[0]).toMatchObject({
		agentId: "agent-1",
		providerId: "bot-1",
		eventId: "event-1",
		peerId: "group-1",
		senderId: "sender-1",
		threadId: null,
	});
});
it("maps authenticated media callbacks to Worker-only download material (#3227)", async () => {
	const s = await setup();
	await s.authenticate();
	s.push({
		msgid: "media-event",
		msgtype: "file",
		file: { url: "https://provider.test/media/file-1", aeskey: "fixture-key" },
	});
	s.push({
		msgid: "voice-event",
		msgtype: "voice",
		voice: { content: "语音转写的问题" },
	});
	s.push({
		msgid: "mixed-event",
		msgtype: "mixed",
		mixed: {
			msg_item: [
				{ msgtype: "text", text: { content: "第一段" } },
				{
					msgtype: "image",
					image: { url: "https://provider.test/media/image-1", aeskey: "k1" },
				},
				{ msgtype: "text", text: { content: "第二段" } },
				{
					msgtype: "image",
					image: { url: "https://provider.test/media/image-2", aeskey: "k2" },
				},
			],
		},
	});
	// 没有 aeskey 无法解密，按无效帧丢弃。
	s.push({
		msgid: "keyless-event",
		msgtype: "image",
		image: { url: "https://provider.test/media/image-3" },
	});
	await expect.poll(() => s.messages.length).toBe(3);
	const byEvent = Object.fromEntries(
		s.messages.map((received) => [received.eventId, received]),
	);
	const expiresAt = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/);
	expect(byEvent["media-event"]).toMatchObject({
		text: "",
		media: [
			{
				kind: "file",
				name: null,
				download: {
					url: "https://provider.test/media/file-1",
					aesKey: "fixture-key",
					expiresAt,
				},
			},
		],
	});
	// voice 在长连接里只是转写文本，按普通文本受理。
	expect(byEvent["voice-event"]?.text).toBe("语音转写的问题");
	expect(byEvent["voice-event"]).not.toHaveProperty("media");
	expect(byEvent["mixed-event"]).toMatchObject({
		text: "第一段\n第二段",
		media: [
			{
				kind: "image",
				name: null,
				download: { url: "https://provider.test/media/image-1", aesKey: "k1" },
			},
			{
				kind: "image",
				name: null,
				download: { url: "https://provider.test/media/image-2", aesKey: "k2" },
			},
		],
	});
	expect(byEvent["keyless-event"]).toBeUndefined();
	// 下载地址 5 分钟内有效，不晚于收到后 5 分钟。
	const expiry = Date.parse(
		byEvent["media-event"]?.media?.[0]?.download?.expiresAt ?? "",
	);
	expect(expiry - Date.now()).toBeLessThanOrEqual(300_000);
	expect(expiry - Date.now()).toBeGreaterThan(290_000);
});
it("returns unknown on lost ACK and does not resend after reconnect", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const reply = once(s.socket, "message");
	const result = s.adapter.sender.send({
		scope: message,
		replyHandle: message.replyHandle,
		text: "fixture answer",
	});
	const [raw] = await reply;
	expect(JSON.parse(raw.toString())).toMatchObject({
		cmd: "aibot_respond_msg",
		headers: { req_id: "request-1" },
		body: {
			msgtype: "stream",
			stream: { finish: true, content: "fixture answer" },
		},
	});
	const reconnected = once(s.server, "connection");
	s.socket.terminate();
	expect(await result).toBe("unknown");
	const [nextSocket] = (await reconnected) as [WebSocket];
	const [nextAuth] = await once(nextSocket, "message");
	const received: string[] = [];
	nextSocket.on("message", (data) => received.push(data.toString()));
	nextSocket.send(
		JSON.stringify({
			headers: JSON.parse(nextAuth.toString()).headers,
			errcode: 0,
		}),
	);
	await expect
		.poll(() => s.states.filter((status) => status === "connected").length)
		.toBe(2);
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(received).toEqual([]);
	s.adapter.close();
	expect(
		await s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "fixture answer",
		}),
	).toBe("failed");
});
it("keeps concurrent group replies on their original bot and stream across a reconnect", async () => {
	const first = await setup();
	const second = await setup({ instance: "2" });
	await Promise.all([first.authenticate(), second.authenticate()]);
	const routes = new Map<string, { socket: WebSocket; stream: string }>();
	const delivered: string[] = [];
	function record(socket: WebSocket) {
		socket.on("message", (data) => {
			const frame = JSON.parse(data.toString());
			if (frame.cmd !== "aibot_respond_msg") return;
			const request = frame.headers.req_id;
			const stream = frame.body.stream;
			expect(stream.content).toBe(
				`${stream.finish ? "answer" : "working"} ${request}`,
			);
			if (stream.finish) {
				expect(routes.get(request)?.socket).toBe(socket);
				expect(routes.get(request)?.stream).toBe(stream.id);
				delivered.push(request);
			} else {
				expect(routes.has(request)).toBe(false);
				routes.set(request, { socket, stream: stream.id });
			}
			socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
		});
	}
	async function accept(
		bot: typeof first,
		sender: string,
		id: string,
		socket = bot.socket,
	) {
		bot.push({ msgid: id, from: { userid: sender } }, id, socket);
		const message = await vi.waitFor(() => {
			const admitted = bot.messages.find((item) => item.eventId === id);
			if (!admitted) throw new Error("Awaiting admitted message");
			return admitted;
		});
		expect(message.senderId).toBe(sender);
		const route = { scope: message, replyHandle: message.replyHandle };
		expect(
			await bot.adapter.acknowledge({ ...route, text: `working ${id}` }),
		).toBe("sent");
		expect(routes.get(id)?.socket).toBe(socket);
		expect(routes.get(id)?.stream).toBe(
			JSON.parse(message.replyHandle).websocket.streamId,
		);
		return () => bot.adapter.sender.send({ ...route, text: `answer ${id}` });
	}
	record(first.socket);
	record(second.socket);
	const [stale, early, late] = await Promise.all([
		accept(first, "alice", "first-alice"),
		accept(first, "bob", "first-bob"),
		accept(second, "alice", "second-alice"),
	]);
	expect(await early()).toBe("sent");
	const connected = once(first.server, "connection");
	first.socket.terminate();
	const [nextSocket] = (await connected) as [WebSocket];
	const [auth] = await once(nextSocket, "message");
	record(nextSocket);
	nextSocket.send(
		JSON.stringify({
			headers: JSON.parse(auth.toString()).headers,
			errcode: 0,
		}),
	);
	await expect
		.poll(() => first.states.filter((s) => s === "connected").length)
		.toBe(2);
	const current = await accept(first, "bob", "reconnected-bob", nextSocket);
	expect(await stale()).toBe("failed");
	expect(await late()).toBe("sent");
	expect(await current()).toBe("sent");
	expect(delivered).toEqual(["first-bob", "second-alice", "reconnected-bob"]);
	expect(new Set(Array.from(routes.values(), (r) => r.stream)).size).toBe(4);
}, 15_000);

it("only reports sent after provider ACK and rejects a swapped sender", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	expect(
		await s.adapter.sender.send({
			scope: { ...message, senderId: "other-user" },
			replyHandle: message.replyHandle,
			text: "fixture answer",
		}),
	).toBe("failed");
	const reply = once(s.socket, "message");
	const result = s.adapter.sender.send({
		scope: message,
		replyHandle: message.replyHandle,
		text: "fixture answer",
	});
	const [raw] = await reply;
	s.socket.send(
		JSON.stringify({ headers: JSON.parse(raw.toString()).headers, errcode: 0 }),
	);
	expect(await result).toBe("sent");
});
// #3077：受理后立即发 finish=false 的处理中提示，最终回复在同一 stream 上 finish=true 覆盖它。
it("acknowledges on the message stream first and finishes the same stream with the reply", async () => {
	const s = await setup();
	await s.authenticate();
	const before = Date.now();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	// 回复有效期留在官方 stream 的 10 分钟时限之内。
	const lifetime = Date.parse(message.replyExpiresAt) - before;
	expect(lifetime).toBeGreaterThan(530_000);
	expect(lifetime).toBeLessThanOrEqual(540_000 + 1_000);
	const frames: Record<string, unknown>[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		frames.push(frame);
		// ACK 延迟一点：最终回复必须等处理中提示的 ACK 之后才发出。
		setTimeout(
			() =>
				s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 })),
			frames.length === 1 ? 150 : 0,
		);
	});
	const acknowledged = s.adapter.acknowledge({
		scope: message,
		replyHandle: message.replyHandle,
		text: "已收到，正在处理…",
	});
	const replied = s.adapter.sender.send({
		scope: message,
		replyHandle: message.replyHandle,
		text: "fixture answer",
	});
	expect(await acknowledged).toBe("sent");
	expect(await replied).toBe("sent");
	expect(frames).toHaveLength(2);
	const [first, second] = frames as {
		headers: { req_id: string };
		body: { stream: { id: string; finish: boolean; content: string } };
	}[];
	expect(first).toMatchObject({
		cmd: "aibot_respond_msg",
		headers: { req_id: "request-1" },
		body: {
			msgtype: "stream",
			stream: { finish: false, content: "已收到，正在处理…" },
		},
	});
	expect(second).toMatchObject({
		cmd: "aibot_respond_msg",
		headers: { req_id: "request-1" },
		body: {
			msgtype: "stream",
			stream: { finish: true, content: "fixture answer" },
		},
	});
	expect(second?.body.stream.id).toBe(first?.body.stream.id);
});
it("updates queued notices on the original stream and drops a frame when /new closes its receipt", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const route = { scope: message, replyHandle: message.replyHandle };
	const frames: { id: string; content: string }[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		if (frame.cmd !== "aibot_respond_msg") return;
		frames.push(frame.body.stream);
		s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
	});
	expect(
		await s.adapter.acknowledge({
			...route,
			text: "queued",
			prepare: async () => true,
		}),
	).toBe("sent");
	expect(
		await s.adapter.updateNotice({
			...route,
			text: "stopping",
			prepare: async () => true,
		}),
	).toBe("sent");
	const stale = s.adapter.updateNotice({
		...route,
		text: "started",
		prepare: async () => false,
	});
	expect(await stale).toBe("failed");
	expect(frames.map((frame) => frame.content)).toEqual(["queued", "stopping"]);
	expect(frames[0]?.id).toBe(frames[1]?.id);
});
it("an unauthorized steer leaves the first authorized control reply available", async () => {
	const s = await setup();
	await s.authenticate();
	const requests = ["steer-revoked", "steer-current", "steer-suppressed"];
	for (const request of requests) s.push({}, request);
	await expect.poll(() => s.messages.length).toBe(requests.length);
	const frames = provider(s.socket);
	let reserved = false;
	for (const [index, scope] of s.messages.entries()) {
		const status = await s.adapter.sender.send({
			scope,
			replyHandle: scope.replyHandle,
			text: "已接受补充",
			revalidate: async () => index !== 0,
			reserveNativeControl: async () => {
				if (reserved) return "suppressed";
				reserved = true;
				return "send";
			},
		});
		expect(status).toBe(["failed", "sent", "not_sent"][index]);
	}
	expect(frames.map((frame) => frame.headers.req_id)).toEqual([
		"steer-current",
	]);
});

it("can send the competing steer after the first reservation expires before submission", async () => {
	let time = Date.now();
	const s = await setup({ now: () => new Date(time) });
	await s.authenticate();
	s.push({}, "steer-expiring");
	await expect.poll(() => s.messages.length).toBe(1);
	time += 60_000;
	s.push({}, "steer-eligible");
	await expect.poll(() => s.messages.length).toBe(2);
	const frames = provider(s.socket);
	const [first, second] = s.messages;
	if (!first || !second) throw new Error("Missing competing replies");

	const reserved = Promise.withResolvers<void>();
	const release = Promise.withResolvers<"send">();
	const input = (scope: WecomMessageV1) => ({
		scope,
		replyHandle: scope.replyHandle,
		text: "已接受补充",
		revalidate: async () => true,
	});
	const expiring = s.adapter.sender.send({
		...input(first),
		reserveNativeControl: () => {
			reserved.resolve();
			return release.promise;
		},
	});
	try {
		await reserved.promise;
		expect(
			await s.adapter.sender.send({
				...input(second),
				reserveNativeControl: async () => "pending",
			}),
		).toBe("retry_unsubmitted");
	} finally {
		time = Date.parse(JSON.parse(first.replyHandle).expiresAt) + 1;
		release.resolve("send");
		await expiring;
	}
	expect(await expiring).toBe("not_sent");
	expect(
		await s.adapter.sender.send({
			...input(second),
			reserveNativeControl: async () => "send",
		}),
	).toBe("sent");
	expect(frames.map((frame) => frame.headers.req_id)).toEqual([
		"steer-eligible",
	]);
});

it("does not acknowledge a stream whose final reply has started", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const frames: string[] = [];
	s.socket.on("message", (data) => {
		frames.push(data.toString());
		s.socket.send(
			JSON.stringify({
				headers: JSON.parse(data.toString()).headers,
				errcode: 0,
			}),
		);
	});
	expect(
		await s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "fixture answer",
		}),
	).toBe("sent");
	expect(
		await s.adapter.acknowledge({
			scope: message,
			replyHandle: message.replyHandle,
			text: "已收到，正在处理…",
		}),
	).toBe("failed");
	// 其他会话的路由或已关闭的连接同样不发。
	expect(
		await s.adapter.acknowledge({
			scope: { ...message, senderId: "other-user" },
			replyHandle: message.replyHandle,
			text: "已收到，正在处理…",
		}),
	).toBe("failed");
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(frames).toHaveLength(1);
});
it("does not send a bot reply after the final actor authorization is revoked", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const sent: string[] = [];
	s.socket.on("message", (data) => sent.push(data.toString()));
	let checks = 0;
	expect(
		await s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "fixture answer",
			revalidate: async () => {
				checks++;
				return false;
			},
		}),
	).toBe("failed");
	expect(checks).toBe(1);
	expect(sent).toEqual([]);
});
it("adds a zero-width change when the final text matches the last intermediate frame", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const frames: { content: string; finish: boolean }[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		if (frame.cmd !== "aibot_respond_msg") return;
		frames.push({
			content: frame.body.stream.content,
			finish: frame.body.stream.finish,
		});
		s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
	});
	const route = { scope: message, replyHandle: message.replyHandle };
	expect(
		await s.adapter.sender.update({
			...route,
			text: "累计答案",
			prepare: async () => true,
		}),
	).toBe("queued");
	await expect.poll(() => frames.length).toBe(1);
	expect(await s.adapter.sender.send({ ...route, text: "累计答案" })).toBe(
		"sent",
	);
	expect(frames).toEqual([
		{ content: "累计答案", finish: false },
		{ content: "累计答案\u200b", finish: true },
	]);
});
it.each([
	{ accepted: "A", final: "A", expected: "A\u200b" },
	{ accepted: null, final: "B", expected: "B" },
])(
	"compares final $final with the last accepted content after a rejected update",
	async ({ accepted, final, expected }) => {
		let instant = Date.now();
		const s = await setup({ now: () => new Date(instant) });
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0];
		if (!message) throw new Error("Missing admitted message");
		const route = { scope: message, replyHandle: message.replyHandle };
		const contents: string[] = [];
		s.socket.on("message", (data) => {
			const frame = JSON.parse(data.toString());
			const { content, finish } = frame.body.stream;
			contents.push(content);
			instant += 2000;
			s.socket.send(
				JSON.stringify({
					headers: frame.headers,
					errcode: !finish && content === "B" ? 40008 : 0,
				}),
			);
		});
		if (accepted) {
			expect(await s.adapter.acknowledge({ ...route, text: accepted })).toBe(
				"sent",
			);
		}
		await s.adapter.sender.update({
			...route,
			text: "B",
			prepare: async () => true,
		});
		await expect.poll(() => contents.at(-1)).toBe("B");
		expect(await s.adapter.sender.send({ ...route, text: final })).toBe("sent");
		expect(contents).toEqual(
			accepted ? [accepted, "B", expected] : ["B", expected],
		);
	},
);
it.each([0, 40008])(
	"compares rendered progress before reserving a frame after ACK %i",
	async (firstErrcode) => {
		let instant = Date.now();
		const s = await setup({ now: () => new Date(instant) });
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0];
		if (!message) throw new Error("Missing admitted message");
		const route = { scope: message, replyHandle: message.replyHandle };
		let writes = 0;
		const frames = provider(s.socket, () => {
			instant += 2000;
			return { errcode: ++writes === 1 ? firstErrcode : 0 };
		});
		const prefix = `${"文".repeat(6825)}ab`;
		expect(await s.adapter.acknowledge({ ...route, text: `${prefix}甲` })).toBe(
			firstErrcode ? "failed" : "sent",
		);
		const prepare = vi.fn(async () => true);
		expect(
			await s.adapter.sender.update({ ...route, text: `${prefix}乙`, prepare }),
		).toBe("queued");
		expect(await s.adapter.sender.send({ ...route, text: "业务终态" })).toBe(
			"sent",
		);
		expect(prepare).toHaveBeenCalledTimes(firstErrcode ? 1 : 0);
		expect(frames).toHaveLength(firstErrcode ? 3 : 2);
	},
);
it("adds a zero-width change when the final text matches the processing acknowledgement", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const frames: { content: string; finish: boolean }[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		if (frame.cmd !== "aibot_respond_msg") return;
		frames.push({
			content: frame.body.stream.content,
			finish: frame.body.stream.finish,
		});
		s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
	});
	const route = { scope: message, replyHandle: message.replyHandle };
	await expect(
		s.adapter.acknowledge({ ...route, text: "已收到，正在处理…" }),
	).resolves.toBe("sent");
	await expect(
		s.adapter.sender.send({ ...route, text: "已收到，正在处理…" }),
	).resolves.toBe("sent");
	expect(frames).toEqual([
		{ content: "已收到，正在处理…", finish: false },
		{ content: "已收到，正在处理…\u200b", finish: true },
	]);
});
// Hermes ccd8fab2fa1d830a46cfeefe47c155d5d6a9aeea 的原始输入与逐帧对照：
// https://github.com/AgoraIO-Extensions/agent-infra/issues/4586#issuecomment-7250493115
const cumulative: string[] = [];
let answer = "累计 ";
for (let n = 1; n <= 86; n++) {
	answer += `第${n}段🙂`;
	cumulative.push(answer);
}
const utf8Boundary = `${"中".repeat(6_824)}🙂xxxx`;
function streamTrace(name: string, progress: string[], final: string) {
	return {
		name,
		requestId: `trace-${name}`,
		steps: [
			...progress.map((text) => ({ kind: "progress", text })),
			{ kind: "final", text: final },
		],
	};
}
const streamTraces = [
	streamTrace("budget-86", cumulative, answer),
	streamTrace("utf8-20480", [utf8Boundary], utf8Boundary),
];
it("reproduces the pinned Hermes trace input SHA-256", () => {
	const input = `${JSON.stringify({ cases: streamTraces }, null, 2)}\n`;
	expect(createHash("sha256").update(input).digest("hex")).toBe(
		"4f872e5005223e0ac3177d61c73658b20bf6e1406f76ec7554c0cde3f79640ef",
	);
});
it.each(streamTraces)(
	"replays the pinned Hermes $name stream and final",
	async (trace) => {
		let instant = Date.UTC(2026, 0, 1);
		const s = await setup({ now: () => new Date(instant) });
		await s.authenticate();
		s.push({}, trace.requestId);
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0];
		if (!message) throw new Error("Missing admitted message");
		const route = { scope: message, replyHandle: message.replyHandle };
		const id = JSON.parse(message.replyHandle).websocket.streamId;
		const frames = provider(s.socket);
		if (trace.name === "budget-86") {
			expect(
				await s.adapter.updateNotice({
					...route,
					text: "已收到，正在停止上一轮",
					prepare: async () => true,
				}),
			).toBe("sent");
			expect(frames.shift()?.body.stream).toEqual({
				id,
				finish: false,
				content: "已收到，正在停止上一轮",
			});
			instant += 3_000;
		}
		const seed = "<think></think>";
		expect(
			await s.adapter.sender.update({
				...route,
				text: seed,
				prepare: async () => true,
			}),
		).toBe("queued");
		await expect.poll(() => frames.length).toBe(1);
		// Hermes emits the full boundary progress. The Adapter reserves three UTF-8
		// bytes there for a possible zero-width final suffix.
		const expectedProgress =
			trace.name === "budget-86"
				? cumulative.slice(0, 84)
				: [`${"中".repeat(6_824)}🙂x`];
		const prepare = vi.fn(async () => true);
		for (const [index, step] of trace.steps.entries()) {
			instant += 3_000;
			if (step.kind === "final") {
				expect(await s.adapter.sender.send({ ...route, text: step.text })).toBe(
					"sent",
				);
			} else {
				await s.adapter.sender.update({ ...route, text: step.text, prepare });
				if (index < expectedProgress.length) {
					await expect
						.poll(() => frames.length, { interval: 1 })
						.toBe(index + 2);
				}
			}
		}
		expect(prepare).toHaveBeenCalledTimes(expectedProgress.length);
		expect(frames.map((frame) => [frame.cmd, frame.headers.req_id])).toEqual(
			Array.from({ length: expectedProgress.length + 2 }, () => [
				"aibot_respond_msg",
				trace.requestId,
			]),
		);
		expect(frames.map((frame) => frame.body.stream)).toEqual([
			{ id, content: seed, finish: false },
			...expectedProgress.map((content) => ({ id, content, finish: false })),
			{
				id,
				content: trace.name === "budget-86" ? answer : utf8Boundary,
				finish: true,
			},
		]);
	},
	15_000,
);
it.each([
	{ tail: "ab", progressTail: "ab", finalTail: "ab\u200b" },
	{ tail: "中", progressTail: "", finalTail: "中" },
	{ tail: "中x", progressTail: "", finalTail: "中x" },
	{ tail: "中xx", progressTail: "", finalTail: "中xx" },
	{ tail: "😀", progressTail: "", finalTail: "😀" },
])(
	"sends exact UTF-8 progress and final frames for $tail after a 20,475-byte prefix",
	async ({ tail, progressTail, finalTail }) => {
		const s = await admitted();
		const frames = provider(s.socket);
		const prefix = "中".repeat(6_825);
		const content = prefix + tail;
		const route = { scope: s.message, replyHandle: s.message.replyHandle };
		const id = JSON.parse(route.replyHandle).websocket.streamId;
		await s.adapter.sender.update({
			...route,
			text: content,
			prepare: async () => true,
		});
		await expect.poll(() => frames.length).toBe(1);
		expect(await s.adapter.sender.send({ ...route, text: content })).toBe(
			"sent",
		);
		expect(frames.map((frame) => frame.body.stream)).toEqual([
			{ id, content: prefix + progressTail, finish: false },
			{ id, content: prefix + finalTail, finish: true },
		]);
	},
);
it.each(["late ACK", "revoked authorization"] as const)(
	"does not send a final after native waiting with %s",
	async (failure) => {
		const s = await admitted();
		const frames: {
			headers: { req_id: string };
			body: { stream: { finish: boolean; content: string } };
		}[] = [];
		s.socket.on("message", (data) => {
			const frame = JSON.parse(data.toString());
			if (frame.cmd === "aibot_respond_msg") frames.push(frame);
		});
		const route = { scope: s.message, replyHandle: s.message.replyHandle };
		const authorizeNativeFrame = vi.fn(async (frame: "waiting" | "final") =>
			frame === "waiting" ? ("allowed" as const) : ("denied" as const),
		);
		const result = s.adapter.sender.send({
			...route,
			text: "private final",
			authorizeNativeFrame,
		});
		await expect.poll(() => frames.length).toBe(1);
		const [seed] = frames;
		expect(seed?.body.stream).toMatchObject({
			content: "<think></think>",
			finish: false,
		});
		const acknowledge = () =>
			s.socket.send(JSON.stringify({ headers: seed?.headers, errcode: 0 }));
		if (failure === "revoked authorization") acknowledge();
		expect(await result).toBe(
			failure === "late ACK" ? "stream_ack_unknown" : "cancelled",
		);
		if (failure === "late ACK") acknowledge();
		expect(authorizeNativeFrame.mock.calls.map(([frame]) => frame)).toEqual(
			failure === "revoked authorization" ? ["waiting", "final"] : ["waiting"],
		);
		expect(
			await s.adapter.sender.send({ ...route, text: "private final" }),
		).toBe("failed");
		expect(frames).toHaveLength(1);
	},
	15_000,
);

it("retries a known rejected waiting frame and then sends cumulative text", async () => {
	const s = await admitted();
	let refused = false;
	const frames = provider(s.socket, () => {
		if (!refused) {
			refused = true;
			return { errcode: 40008, errmsg: "rejected" };
		}
		return { errcode: 0 };
	});
	const route = { scope: s.message, replyHandle: s.message.replyHandle };
	const rejected = vi.fn();
	const prepare = async () => true;
	await s.adapter.sender.update({
		...route,
		text: "<think></think>",
		prepare,
		onWaitingUnaccepted: rejected,
	});
	await expect.poll(() => rejected.mock.calls.length).toBe(1);
	await s.adapter.sender.update({
		...route,
		text: "<think></think>",
		prepare,
		onWaitingUnaccepted: rejected,
	});
	await expect.poll(() => frames.length, { timeout: 3_000 }).toBe(2);
	await s.adapter.sender.update({
		...route,
		text: "累计正文",
		prepare,
		requiresNativeWaiting: true,
	});
	await expect.poll(() => frames.length, { timeout: 3_000 }).toBe(3);
	expect(frames.map((frame) => frame.body.stream)).toEqual([
		expect.objectContaining({ content: "<think></think>", finish: false }),
		expect.objectContaining({ content: "<think></think>", finish: false }),
		expect.objectContaining({ content: "累计正文", finish: false }),
	]);
});

it.each(["waiting", "final"] as const)(
	"keeps the waiting frame and reclaims an unsubmitted final when %s authorization recovers",
	async (unavailableFrame) => {
		const s = await admitted();
		const frames = provider(s.socket);
		const request = {
			scope: s.message,
			replyHandle: s.message.replyHandle,
			text: "最终正文",
		};
		expect(
			await s.adapter.sender.send({
				...request,
				authorizeNativeFrame: async (frame) =>
					frame === unavailableFrame ? "unavailable" : "allowed",
			}),
		).toBe("revalidation_unavailable");
		expect(
			await s.adapter.sender.send({
				...request,
				authorizeNativeFrame: async () => "allowed",
			}),
		).toBe("sent");
		expect(frames.map((frame) => frame.body.stream)).toEqual([
			expect.objectContaining({ content: "<think></think>", finish: false }),
			expect.objectContaining({ content: "最终正文", finish: true }),
		]);
	},
);

it.each([1, 2, 3])(
	"retries a native reply after a transient failure on lease lookup %i",
	async (failingLookup) => {
		let lookupsUntilFailure = 0;
		const s = await setup({
			isCurrent: async () => {
				if (--lookupsUntilFailure === 0) throw new Error("lease unavailable");
				return true;
			},
		});
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const [message] = s.messages;
		if (!message) throw new Error("Missing admitted message");
		const frames = provider(s.socket);
		const request = {
			scope: message,
			replyHandle: message.replyHandle,
			text: "最终正文",
			authorizeNativeFrame: async () => "allowed" as const,
		};
		lookupsUntilFailure = failingLookup;
		expect(await s.adapter.sender.send(request)).toBe(
			"revalidation_unavailable",
		);
		expect(await s.adapter.sender.send(request)).toBe("sent");
		expect(frames.map((frame) => frame.body.stream)).toEqual([
			expect.objectContaining({ content: "<think></think>", finish: false }),
			expect.objectContaining({ content: "最终正文", finish: true }),
		]);
	},
);

it.each([
	{ age: 329_999, outcome: "sent" },
	{ age: 330_000, outcome: "expired_unaccepted" },
	{ age: 270_999, outcome: "sent", protocolWindowMs: 331_000 },
	{ age: 271_000, outcome: "expired_unaccepted", protocolWindowMs: 331_000 },
])(
	"uses the earlier safe or protocol deadline at stream age $age ms",
	async ({ age, outcome, protocolWindowMs }) => {
		let instant = Date.parse("2026-01-01");
		const s = await setup({
			now: () => new Date(instant),
			protocolWindowMs,
		});
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const [message] = s.messages;
		if (!message) throw new Error("Missing admitted message");
		const frames = provider(s.socket);
		const input = { scope: message, replyHandle: message.replyHandle };
		// The native stream starts with the first frame, after the provider receipt.
		instant += 60_000;
		expect(
			await s.adapter.acknowledge({ ...input, text: "<think></think>" }),
		).toBe("sent");
		instant += age;
		expect(await s.adapter.sender.send({ ...input, text: "final" })).toBe(
			outcome,
		);
		expect(frames.map((frame) => frame.body.stream)).toMatchObject(
			outcome === "sent"
				? [{ finish: false }, { finish: true }]
				: [{ finish: false }],
		);
	},
);

it.each([
	[846604, "expired_unaccepted"],
	[846608, "expired_unaccepted"],
	[6000, "unknown"],
] as const)(
	"classifies passive SDK final ACK %s",
	async (errcode, expected) => {
		const s = await admitted();
		const frames = provider(s.socket, () => ({ errcode }));
		const input = {
			scope: s.message,
			replyHandle: s.message.replyHandle,
			text: "final",
		};
		expect(await s.adapter.sender.send(input)).toBe(expected);
		expect(await s.adapter.sender.send(input)).toBe("failed");
		expect(frames.map((frame) => frame.body.stream)).toEqual([
			expect.objectContaining({ finish: true }),
		]);
	},
);

it("closes with the acknowledged cumulative answer and a result location", async () => {
	const s = await admitted();
	const frames = provider(s.socket);
	const input = { scope: s.message, replyHandle: s.message.replyHandle };
	expect(
		await s.adapter.acknowledge({ ...input, text: "<think></think>" }),
	).toBe("sent");
	expect(
		await s.adapter.sender.update({
			...input,
			text: "已显示的回答",
			requiresNativeWaiting: true,
			prepare: async () => true,
		}),
	).toBe("queued");
	await expect.poll(() => frames.length, { timeout: 2_000 }).toBe(2);
	expect(
		await s.adapter.sender.send({
			...input,
			text: "请到平台查看结果",
			appendToAcceptedStream: true,
		}),
	).toBe("sent");
	expect(frames.at(-1)?.body.stream).toMatchObject({
		content: "已显示的回答\n\n请到平台查看结果",
		finish: true,
	});
});

it.each(["capability lookup", "waiting frame", "active submit"] as const)(
	"keeps an unsubmitted original result across a disconnect at %s",
	async (point) => {
		const s = await setup({
			readActiveResultEvidence: async (target) => ({
				...target,
				status: "available",
				evidenceReference: "fixture-record",
				verifiedAt: "2020-01-01",
				validUntil: "2099-01-01",
				maxBytes: 1024,
				perMinute: 30,
				perHour: 1000,
			}),
		});
		await s.authenticate();
		s.push({ chattype: "single" });
		await expect.poll(() => s.messages.length).toBe(1);
		const [message] = s.messages;
		if (!message) throw new Error("Missing admitted message");
		const original = {
			scope: message,
			replyHandle: message.replyHandle,
			text: "original answer",
		};
		const active = {
			...original,
			activeChannelRevision: "c1",
			revalidate: async () => true,
		};
		const capability = {
			...original,
			channelRevision: "c1",
			kind: "text" as const,
		};
		const frames = provider(s.socket);
		const reconnected = once(s.server, "connection");
		const disconnect = async () => {
			s.socket.terminate();
			await expect.poll(() => s.states.at(-1)).toBe("disconnected");
		};
		if (point === "capability lookup") {
			await disconnect();
			expect(await s.adapter.sender.resolveActiveCapability(capability)).toBe(
				"unavailable",
			);
		} else if (point === "waiting frame") {
			expect(
				await s.adapter.sender.send({
					...original,
					streamExpiresAt: message.replyExpiresAt,
					authorizeNativeFrame: async () => {
						await disconnect();
						return "allowed";
					},
				}),
			).toBe("retry_unsubmitted");
		} else {
			expect(
				await s.adapter.sender.send({
					...active,
					revalidate: async () => {
						await disconnect();
						return true;
					},
				}),
			).toBe("retry_unsubmitted");
		}
		expect(frames).toHaveLength(0);
		const [next] = (await reconnected) as [WebSocket];
		const [auth] = await once(next, "message");
		const nextFrames = provider(next);
		next.send(
			JSON.stringify({
				headers: JSON.parse(auth.toString()).headers,
				errcode: 0,
			}),
		);
		await expect
			.poll(() => s.states.filter((status) => status === "connected").length)
			.toBe(2);
		expect(await s.adapter.sender.resolveActiveCapability(capability)).toBe(
			true,
		);
		expect(await s.adapter.sender.send(active)).toBe("sent");
		expect(nextFrames.map((frame) => frame.body.markdown)).toEqual([
			{ content: "original answer" },
		]);
	},
	15_000,
);

it.each(["passive", "active"] as const)(
	"checks the closing conversation after the last lease-only lookup for a %s final",
	async (route) => {
		let sending = false;
		let lookups = 0;
		let contentOpen = true;
		const s = await setup({
			isCurrent: async () => {
				if (sending && ++lookups === 2) contentOpen = false;
				return true;
			},
			readActiveResultEvidence: async (target) => ({
				...target,
				status: "available",
				evidenceReference: "fixture-record",
				verifiedAt: "2020-01-01",
				validUntil: "2099-01-01",
				maxBytes: 1024,
				perMinute: 30,
				perHour: 1000,
			}),
		});
		await s.authenticate();
		s.push({ chattype: "single" });
		await expect.poll(() => s.messages.length).toBe(1);
		const [message] = s.messages;
		if (!message) throw new Error("Missing admitted message");
		const original = { scope: message, replyHandle: message.replyHandle };
		const frames = provider(s.socket);
		if (route === "passive")
			expect(
				await s.adapter.acknowledge({ ...original, text: "<think></think>" }),
			).toBe("sent");
		sending = true;
		expect(
			await s.adapter.sender.send({
				...original,
				text: "closed conversation result",
				...(route === "active"
					? { activeChannelRevision: "c1", revalidate: async () => contentOpen }
					: {
							streamExpiresAt: message.replyExpiresAt,
							authorizeNativeFrame: async () =>
								contentOpen ? ("allowed" as const) : ("denied" as const),
						}),
			}),
		).toBe(route === "active" ? "failed" : "cancelled");
		expect(contentOpen).toBe(false);
		expect(frames.map((frame) => frame.body)).toEqual(
			route === "passive"
				? [
						expect.objectContaining({
							stream: expect.objectContaining({ finish: false }),
						}),
					]
				: [],
		);
	},
);

it.each(["unavailable", "lookup error"] as const)(
	"keeps a managed passive status unsubmitted when revalidation reports %s",
	async (fault) => {
		const s = await admitted();
		const frames = provider(s.socket);
		const input = {
			scope: s.message,
			replyHandle: s.message.replyHandle,
			streamExpiresAt: s.message.replyExpiresAt,
			text: "Original status",
		};
		expect(
			await s.adapter.sender.send({
				...input,
				revalidate: async () => {
					if (fault === "lookup error")
						throw new Error("Fixture lookup unavailable");
					return "unavailable";
				},
			}),
		).toBe("revalidation_unavailable");
		expect(frames).toHaveLength(0);
		expect(
			await s.adapter.sender.send({ ...input, revalidate: async () => true }),
		).toBe("sent");
		expect(frames.map((frame) => frame.body.stream)).toEqual([
			expect.objectContaining({ content: "Original status", finish: true }),
		]);
	},
);

it("retires a managed passive path when the local lease expires during waiting-frame authorization", async () => {
	let leaseCurrent = true;
	const s = await setup({ isLocallyCurrent: () => leaseCurrent });
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const [message] = s.messages;
	if (!message) throw new Error("Missing admitted message");
	const frames = provider(s.socket);
	expect(
		await s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			streamExpiresAt: message.replyExpiresAt,
			text: "original final",
			authorizeNativeFrame: async () => {
				leaseCurrent = false;
				return "allowed";
			},
		}),
	).toBe("expired_unaccepted");
	expect(frames).toHaveLength(0);
});
it("does not submit the reserved waiting frame after the local lease has expired", async () => {
	let leaseCurrent = true;
	const s = await setup({ isLocallyCurrent: () => leaseCurrent });
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const [message] = s.messages;
	if (!message) throw new Error("Missing admitted message");
	const frames = provider(s.socket);
	expect(
		await s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "private final",
			authorizeNativeFrame: async () => {
				leaseCurrent = false;
				return "allowed";
			},
		}),
	).toBe("cancelled");
	expect(frames).toHaveLength(0);
});

it("keeps the original reply when two messages carry the same request ID", async () => {
	const s = await admitted();
	const frames = provider(s.socket);
	const first = { scope: s.message, replyHandle: s.message.replyHandle };
	s.push({ msgid: "distinct-message", chatid: "other-peer" }, "request-1");
	await expect.poll(() => s.messages.length).toBe(2);
	const other = s.messages[1];
	if (!other) throw new Error("Missing second message");
	const prepare = async () => true;
	await expect(
		Promise.all([
			s.adapter.sender.update({ ...first, text: "<think></think>", prepare }),
			s.adapter.sender.update({
				scope: other,
				replyHandle: other.replyHandle,
				text: "other answer",
				prepare,
			}),
		]),
	).resolves.toEqual(["queued", "failed"]);
	await expect.poll(() => frames.length).toBe(1);
	expect(
		await s.adapter.sender.send({
			scope: other,
			replyHandle: other.replyHandle,
			text: "other final",
		}),
	).toBe("failed");
	expect(
		await s.adapter.sender.send({ ...first, text: "original answer" }),
	).toBe("sent");
	expect(frames.map(({ body }) => body.stream)).toEqual([
		{
			id: JSON.parse(first.replyHandle).websocket.streamId,
			content: "<think></think>",
			finish: false,
		},
		{
			id: JSON.parse(first.replyHandle).websocket.streamId,
			content: "original answer",
			finish: true,
		},
	]);
});

it("retains an ambiguous stream across context saturation and never falsely confirms final", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const frames: {
		headers: { req_id: string };
		body: { stream: { finish: boolean } };
	}[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		if (frame.cmd === "aibot_respond_msg") frames.push(frame);
	});
	const route = { scope: message, replyHandle: message.replyHandle };
	const acknowledgement = s.adapter.acknowledge({ ...route, text: "progress" });
	await expect.poll(() => frames.length).toBe(1);
	expect(await acknowledgement).toBe("unknown");
	for (let index = 0; index < 256; index++) {
		s.push(
			{ msgid: `other-${index}`, chatid: `other-${index}` },
			`other-${index}`,
		);
		await expect.poll(() => s.messages.length, { interval: 1 }).toBe(index + 2);
		const other = s.messages.at(-1);
		if (!other) throw new Error("Missing other message");
		await s.adapter.sender.update({
			scope: other,
			replyHandle: other.replyHandle,
			text: "progress",
			prepare: async () => true,
		});
	}
	s.socket.send(JSON.stringify({ headers: frames[0]?.headers, errcode: 0 }));
	expect(
		await s.adapter.sender.update({
			...route,
			text: "later",
			prepare: async () => true,
		}),
	).toBe("failed");
	expect(frames.every((frame) => !frame.body.stream.finish)).toBe(true);
	expect(await s.adapter.sender.send({ ...route, text: "final again" })).toBe(
		"failed",
	);
}, 15_000);
// #3377：同一 stream 只有一个发送者：上一帧 ACK 后才发下一帧，相邻两帧至少间隔 1 秒，
// 等待期间只保留最新全量；最终回复先等在途的进度帧结束，之后不再有进度帧。
it("streams progress as overwrites of one reply, gated by ACK and at most one frame per second (#3377)", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const frames: {
		at: number;
		frame: {
			headers: { req_id: string };
			body: { stream: { id: string; finish: boolean; content: string } };
		};
	}[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		frames.push({ at: Date.now(), frame });
		// ACK 都迟到：下一帧必须等上一帧的 ACK，最终回复也不能与在途的进度帧交错。
		setTimeout(
			() =>
				s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 })),
			300,
		);
	});
	const route = { scope: message, replyHandle: message.replyHandle };
	expect(
		await s.adapter.sender.update({
			...route,
			text: "<think></think>",
			prepare: async () => true,
		}),
	).toBe("queued");
	await expect.poll(() => frames.length).toBe(1);
	const prepared: string[] = [];
	const prepare = (label: string) => async () => {
		prepared.push(label);
		return true;
	};
	expect(
		await s.adapter.sender.update({
			...route,
			text: "正在",
			prepare: prepare("a"),
		}),
	).toBe("queued");
	expect(
		await s.adapter.sender.update({
			...route,
			text: "正在写🙂",
			prepare: prepare("b"),
		}),
	).toBe("queued");
	await expect.poll(() => frames.length, { timeout: 3_000 }).toBe(2);
	// 中间的内容被最新全量合并，只复核并发送最后一帧。
	expect(prepared).toEqual(["b"]);
	const replied = s.adapter.sender.send({ ...route, text: "最终答案" });
	expect(await replied).toBe("sent");
	expect(
		await s.adapter.sender.update({
			...route,
			text: "迟到的进度",
			prepare: prepare("c"),
		}),
	).toBe("failed");
	await new Promise((resolve) => setTimeout(resolve, 1_200));
	const contents = frames.map(({ frame }) => [
		frame.body.stream.content,
		frame.body.stream.finish,
	]);
	expect(contents).toEqual([
		["<think></think>", false],
		["正在写🙂", false],
		["最终答案", true],
	]);
	expect(new Set(frames.map(({ frame }) => frame.body.stream.id)).size).toBe(1);
	expect(new Set(frames.map(({ frame }) => frame.headers.req_id))).toEqual(
		new Set(["request-1"]),
	);
	const [first, second, third] = frames;
	expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(950);
	// 最终回复在第二帧 ACK（延迟 300ms）之后才发出。
	expect((third?.at ?? 0) - (second?.at ?? 0)).toBeGreaterThanOrEqual(280);
	// 终态发送后，控制提示不能再使用该 stream。
	expect(
		await s.adapter.acknowledge({ ...route, text: "已收到，正在处理…" }),
	).toBe("failed");
	expect(prepared).toEqual(["b"]);
});
it("continues streaming during slow revalidation and coalesces progress awaiting an ACK", async () => {
	let instant = Date.now();
	const s = await setup({ now: () => new Date(instant) });
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const route = { scope: message, replyHandle: message.replyHandle };
	const frames: string[] = [];
	const firstAck = Promise.withResolvers<void>();
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		frames.push(frame.body.stream.content);
		instant += 2000;
		const ack = () =>
			s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
		if (frames.length === 1) void firstAck.promise.then(ack);
		else ack();
	});
	const first = Promise.withResolvers<boolean>();
	await s.adapter.sender.update({
		...route,
		text: "first",
		prepare: () => first.promise,
	});
	await s.adapter.sender.update({
		...route,
		text: "obsolete",
		prepare: async () => true,
	});
	first.resolve(true);
	await expect.poll(() => frames[0]).toBe("first");
	const selected = Promise.withResolvers<void>();
	const next = Promise.withResolvers<boolean>();
	await s.adapter.sender.update({
		...route,
		text: "second",
		prepare: () => {
			selected.resolve();
			return next.promise;
		},
	});
	firstAck.resolve();
	await selected.promise;
	await s.adapter.sender.update({
		...route,
		text: "third",
		prepare: async () => true,
	});
	next.resolve(true);
	await expect.poll(() => frames.at(-1)).toBe("third");
	expect(frames).toEqual(["first", "second", "third"]);
});
it.each(["route", "lease"] as const)(
	"drops progress when the %s expires during pre-send revalidation",
	async (boundary) => {
		let instant = Date.now();
		let leaseValid = true;
		const s = await setup({
			now: () => new Date(instant),
			isLocallyCurrent: () => leaseValid,
		});
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0];
		if (!message) throw new Error("Missing admitted message");
		const frames: string[] = [];
		s.socket.on("message", (data) => {
			const frame = JSON.parse(data.toString());
			frames.push(frame.body.stream.content);
			s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
		});
		const expiresAt = Date.parse(JSON.parse(message.replyHandle).expiresAt);
		const prepare = vi.fn(async () => {
			if (boundary === "route") instant = expiresAt;
			else leaseValid = false;
			return true;
		});
		await s.adapter.sender.update({
			scope: message,
			replyHandle: message.replyHandle,
			text: "expired progress",
			prepare,
		});
		expect(prepare).toHaveBeenCalledOnce();
		// The client's pong reaches this socket after all earlier writes.
		const pong = once(s.socket, "pong");
		s.socket.ping();
		await pong;
		expect(frames).toEqual([]);
	},
);
it("drops a progress frame whose revalidation fails and refuses other routes (#3377)", async () => {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	const frames: string[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		frames.push(frame.body.stream.content);
		s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
	});
	const route = { scope: message, replyHandle: message.replyHandle };
	expect(
		await s.adapter.sender.update({
			...route,
			text: "被拒的帧",
			prepare: async () => false,
		}),
	).toBe("queued");
	expect(
		await s.adapter.sender.update({
			...route,
			text: "抛错的帧",
			prepare: async () => {
				throw new Error("db");
			},
		}),
	).toBe("queued");
	expect(
		await s.adapter.sender.update({
			scope: { ...message, senderId: "other-user" },
			replyHandle: message.replyHandle,
			text: "其他会话",
			prepare: async () => true,
		}),
	).toBe("failed");
	expect(
		await s.adapter.sender.update({
			...route,
			text: "x".repeat(20481),
			prepare: async () => true,
		}),
	).toBe("failed");
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(frames).toEqual([]);
	expect(
		await s.adapter.sender.update({
			...route,
			text: "通过复核的帧",
			prepare: async () => true,
		}),
	).toBe("queued");
	await expect.poll(() => frames).toEqual(["通过复核的帧"]);
	s.adapter.close();
	expect(
		await s.adapter.sender.update({
			...route,
			text: "关闭之后",
			prepare: async () => true,
		}),
	).toBe("failed");
});
it("rejects stale timestamps and stops ingress and replies after losing ownership", async () => {
	const s = await setup();
	await s.authenticate();
	s.push({ create_time: 1 });
	s.push({ text: { content: "x".repeat(32769) } });
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	s.revoke();
	expect(
		await s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "fixture",
		}),
	).toBe("failed");
	expect(s.messages).toHaveLength(1);
	expect(s.states.at(-1)).toBe("disconnected");
});
it("rejects invalid credentials without exposing the provider error", async () => {
	const s = await setup();
	s.socket.send(
		JSON.stringify({
			headers: { req_id: "aibot_subscribe_rejected" },
			errcode: 40014,
			errmsg: "fixture provider secret",
		}),
	);
	await expect.poll(() => s.states).toContain("auth_failed");
	expect(s.messages).toHaveLength(0);
	expect(JSON.stringify(s.states)).not.toContain("fixture provider secret");
});

it("does not send authentication when ownership expires during the handshake", async () => {
	let finish: ((accepted: boolean) => void) | undefined;
	const server = new WebSocketServer({
		host: "127.0.0.1",
		port: 0,
		verifyClient(_info, done) {
			finish = done;
		},
	});
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No address");
	let locallyCurrent = true;
	const frames: unknown[] = [];
	server.on("connection", (socket) =>
		socket.on("message", (data) => frames.push(data)),
	);
	const adapter = createWecomWebSocketV1({
		configuration: {
			agentId: "agent",
			bindingReference: "binding",
			credentialVersion: "v1",
			botId: "bot",
			secret: "fixture",
		},
		endpoint: `ws://127.0.0.1:${address.port}`,
		isCurrent: async () => true,
		isLocallyCurrent: () => locallyCurrent,
		receive: async () => {},
		protectReply: async () => "fixture",
		revealReply: async () => {
			throw new Error("unused");
		},
		observe() {},
	});
	cleanups.push(async () => {
		adapter.close();
		for (const socket of server.clients) socket.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	await adapter.connect();
	await expect.poll(() => typeof finish).toBe("function");
	locallyCurrent = false;
	if (!finish) throw new Error("Missing handshake");
	finish(true);
	await expect.poll(() => adapter.terminalReason).not.toBeNull();
	expect(frames).toEqual([]);
});

it.each([
	{ ack: { errcode: 40014 }, outcome: "failed" },
	{ ack: {}, outcome: "unknown" },
])(
	"classifies provider acknowledgement $outcome through the official SDK",
	async ({ ack, outcome }) => {
		const s = await setup();
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0];
		if (!message) throw new Error("Missing message");
		const reply = once(s.socket, "message");
		const result = s.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "fixture answer",
		});
		const [raw] = await reply;
		s.socket.send(
			JSON.stringify({ headers: JSON.parse(raw.toString()).headers, ...ack }),
		);
		expect(await result).toBe(outcome);
	},
);

it("allows eight distinct requests to await ACK on the same connection", async () => {
	const fixture = await setup();
	await fixture.authenticate();
	for (let i = 0; i < 8; i++)
		fixture.socket.send(
			JSON.stringify({
				cmd: "aibot_msg_callback",
				headers: { req_id: `request-${i}` },
				body: {
					aibotid: "bot-1",
					msgid: `event-${i}`,
					chattype: "group",
					chatid: "group-1",
					from: { userid: "sender-1" },
					msgtype: "text",
					text: { content: "fixture" },
				},
			}),
		);
	await expect.poll(() => fixture.messages.length).toBe(8);
	const replies: { headers: { req_id: string } }[] = [];
	fixture.socket.on("message", (raw) => {
		const frame = JSON.parse(raw.toString());
		if (frame.cmd === "aibot_respond_msg") replies.push(frame);
	});
	const sent = fixture.messages.map((message) =>
		fixture.adapter.sender.send({
			scope: message,
			replyHandle: message.replyHandle,
			text: "fixture reply",
		}),
	);
	// All frames must arrive before any ACK: the SDK queue limit is per request ID.
	await expect.poll(() => replies.length).toBe(8);
	for (const frame of replies)
		fixture.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
	expect(await Promise.all(sent)).toEqual(Array(8).fill("sent"));
});

// #3229：长连接出站媒体：分片上传临时素材后在同一 req_id 上被动回复（工程 Spec §14.2.3）。
type ProviderFrame = {
	cmd: string;
	headers: { req_id: string };
	body: Record<string, unknown> & {
		upload_id?: string;
		chunk_index?: number;
		base64_data?: string;
	};
};
/** 企微服务端替身：按帧类型回 ACK；`respond` 返回 null 表示不回 ACK。 */
function provider(
	socket: WebSocket,
	respond: (frame: ProviderFrame) => Record<string, unknown> | null = () => ({
		errcode: 0,
	}),
) {
	const frames: ProviderFrame[] = [];
	socket.on("message", (data) => {
		const frame = JSON.parse(data.toString()) as ProviderFrame;
		frames.push(frame);
		const defaults: Record<string, Record<string, unknown>> = {
			aibot_upload_media_init: { errcode: 0, body: { upload_id: "upload-1" } },
			aibot_upload_media_finish: {
				errcode: 0,
				body: { media_id: "SENTINEL-MEDIA-ID", type: "file" },
			},
		};
		const ack = respond(frame);
		if (ack)
			socket.send(
				JSON.stringify({
					headers: frame.headers,
					...(defaults[frame.cmd] ?? {}),
					...ack,
				}),
			);
	});
	return frames;
}
async function admitted() {
	const s = await setup();
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0];
	if (!message) throw new Error("Missing admitted message");
	return { ...s, message };
}
const fileBytes = (size: number, seed = 7) =>
	Uint8Array.from({ length: size }, (_, index) => (index * seed) % 251);
function mediaInput(
	message: WecomMessageV1,
	file: { kind: "image" | "video" | "file"; name: string; bytes: Uint8Array },
	overrides: Partial<WecomWebSocketMediaInputV1> = {},
): WecomWebSocketMediaInputV1 {
	return {
		scope: message,
		replyHandle: message.replyHandle,
		file: {
			fileId: `file-${file.name}`,
			name: file.name,
			mediaType: "application/octet-stream",
			sizeBytes: file.bytes.byteLength,
			workspaceReference: `out/${file.name}`,
			kind: file.kind,
		},
		source: {
			actorId: "actor",
			conversationId: "conversation",
			executionId: "execution",
		},
		revalidate: async () => true,
		read: async () => file.bytes,
		...overrides,
	};
}

it.each([
	[330_000, "sent"],
	[540_000, "failed"],
] as const)(
	"uses the provider window for passive media after text ACK, at %d ms",
	async (fileReadyAt, outcome) => {
		const start = Date.parse("2026-01-01");
		let now = start;
		const s = await setup({ now: () => new Date(now) });
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const [message] = s.messages;
		if (!message) throw new Error("Missing admitted message");
		const frames = provider(s.socket);
		expect(
			await s.adapter.acknowledge({
				scope: message,
				replyHandle: message.replyHandle,
				text: "<think></think>",
			}),
		).toBe("sent");
		now = start + 329_999;
		expect(
			await s.adapter.sender.send({
				scope: message,
				replyHandle: message.replyHandle,
				text: "report.pdf",
			}),
		).toBe("sent");
		const bytes = fileBytes(64);
		expect(
			await s.adapter.sender.sendMedia(
				mediaInput(
					message,
					{ kind: "file", name: "report.pdf", bytes },
					{
						read: async () => {
							now = start + fileReadyAt;
							return bytes;
						},
					},
				),
			),
		).toBe(outcome);
		expect(
			frames.filter((frame) => frame.body.msgtype === "file"),
		).toHaveLength(outcome === "sent" ? 1 : 0);
		expect(
			frames.filter((frame) => frame.cmd === "aibot_upload_media_init"),
		).toHaveLength(outcome === "sent" ? 1 : 0);
	},
);
it("AC-1: uploads in 512KB chunks and replies image, file and video after the text stream", async () => {
	const s = await admitted();
	const frames = provider(s.socket);
	const png = fileBytes(600 * 1024);
	const pdf = fileBytes(64, 3);
	const mp4 = fileBytes(2048, 5);
	expect(
		await s.adapter.sender.send({
			scope: s.message,
			replyHandle: s.message.replyHandle,
			text: "chart.png（见下方文件）",
		}),
	).toBe("sent");
	for (const [kind, name, bytes] of [
		["image", "chart.png", png],
		["file", "report.pdf", pdf],
		["video", "demo.mp4", mp4],
	] as const)
		expect(
			await s.adapter.sender.sendMedia(
				mediaInput(s.message, { kind, name, bytes }),
			),
		).toBe("sent");
	expect(frames.map((frame) => frame.cmd)).toEqual([
		"aibot_respond_msg",
		"aibot_upload_media_init",
		"aibot_upload_media_chunk",
		"aibot_upload_media_chunk",
		"aibot_upload_media_finish",
		"aibot_respond_msg",
		"aibot_upload_media_init",
		"aibot_upload_media_chunk",
		"aibot_upload_media_finish",
		"aibot_respond_msg",
		"aibot_upload_media_init",
		"aibot_upload_media_chunk",
		"aibot_upload_media_finish",
		"aibot_respond_msg",
	]);
	expect(frames[0]?.body).toMatchObject({
		msgtype: "stream",
		stream: { finish: true },
	});
	expect(frames[1]?.body).toEqual({
		type: "image",
		filename: "chart.png",
		total_size: png.byteLength,
		total_chunks: 2,
		md5: createHash("md5").update(png).digest("hex"),
	});
	const chunks = frames
		.slice(2, 4)
		.sort(
			(left, right) =>
				(left.body.chunk_index ?? 0) - (right.body.chunk_index ?? 0),
		);
	expect(chunks.map((frame) => frame.body.chunk_index)).toEqual([0, 1]);
	expect(
		Buffer.concat(
			chunks.map((frame) =>
				Buffer.from(frame.body.base64_data ?? "", "base64"),
			),
		).equals(Buffer.from(png)),
	).toBe(true);
	expect(Buffer.from(chunks[0]?.body.base64_data ?? "", "base64")).toHaveLength(
		512 * 1024,
	);
	const replies = frames.filter(
		(frame) =>
			frame.cmd === "aibot_respond_msg" && frame.body.msgtype !== "stream",
	);
	expect(replies).toEqual([
		{
			cmd: "aibot_respond_msg",
			headers: { req_id: "request-1" },
			body: { msgtype: "image", image: { media_id: "SENTINEL-MEDIA-ID" } },
		},
		{
			cmd: "aibot_respond_msg",
			headers: { req_id: "request-1" },
			body: { msgtype: "file", file: { media_id: "SENTINEL-MEDIA-ID" } },
		},
		{
			cmd: "aibot_respond_msg",
			headers: { req_id: "request-1" },
			body: { msgtype: "video", video: { media_id: "SENTINEL-MEDIA-ID" } },
		},
	]);
});

it.each([
	[
		"the upload init is rejected",
		"aibot_upload_media_init",
		{ errcode: 40008 },
	],
	["a chunk is rejected", "aibot_upload_media_chunk", { errcode: 45009 }],
	["the upload returns no media_id", "aibot_upload_media_finish", { body: {} }],
])("AC-3: fails without replying when %s", async (_name, cmd, ack) => {
	const s = await admitted();
	const frames = provider(s.socket, (frame) =>
		frame.cmd === cmd ? ack : { errcode: 0 },
	);
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(s.message, {
				kind: "file",
				name: "report.pdf",
				bytes: fileBytes(64),
			}),
		),
	).toBe("failed");
	expect(frames.some((frame) => frame.cmd === "aibot_respond_msg")).toBe(false);
});

it("AC-3: classifies a rejected media reply as failed", async () => {
	const s = await admitted();
	provider(s.socket, (frame) =>
		frame.cmd === "aibot_respond_msg" ? { errcode: 40008 } : { errcode: 0 },
	);
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(s.message, {
				kind: "image",
				name: "chart.png",
				bytes: fileBytes(64),
			}),
		),
	).toBe("failed");
});

it("AC-3: keeps a media reply whose ACK is lost unknown and does not resend it after reconnect", async () => {
	const s = await admitted();
	const frames = provider(s.socket, (frame) =>
		frame.cmd === "aibot_respond_msg" ? null : { errcode: 0 },
	);
	const reconnected = once(s.server, "connection");
	const result = s.adapter.sender.sendMedia(
		mediaInput(s.message, {
			kind: "file",
			name: "report.pdf",
			bytes: fileBytes(64),
		}),
	);
	await expect
		.poll(() => frames.filter((frame) => frame.cmd === "aibot_respond_msg"))
		.toHaveLength(1);
	s.socket.terminate();
	expect(await result).toBe("unknown");
	const [next] = (await reconnected) as [WebSocket];
	const [auth] = await once(next, "message");
	const after: string[] = [];
	next.on("message", (data) => after.push(data.toString()));
	next.send(
		JSON.stringify({
			headers: JSON.parse(auth.toString()).headers,
			errcode: 0,
		}),
	);
	await expect
		.poll(() => s.states.filter((status) => status === "connected").length)
		.toBe(2);
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect(after).toEqual([]);
	// 旧连接上的回复路由不再可用，同一媒体不会在新连接上发出。
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(s.message, {
				kind: "file",
				name: "report.pdf",
				bytes: fileBytes(64),
			}),
		),
	).toBe("failed");
	expect(after).toEqual([]);
});

it("AC-5: does not read or upload after authorization is revoked, and never exposes media_id", async () => {
	const s = await admitted();
	const frames = provider(s.socket);
	const logs = [
		vi.spyOn(console, "log"),
		vi.spyOn(console, "info"),
		vi.spyOn(console, "warn"),
		vi.spyOn(console, "error"),
		vi.spyOn(console, "debug"),
	];
	let reads = 0;
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(
				s.message,
				{ kind: "file", name: "report.pdf", bytes: fileBytes(64) },
				{
					revalidate: async () => false,
					read: async () => {
						reads++;
						return fileBytes(64);
					},
				},
			),
		),
	).toBe("failed");
	expect(reads).toBe(0);
	expect(frames).toEqual([]);
	// 读取期间撤权：文件不上传到企微。
	let readChecks = 0;
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(
				s.message,
				{ kind: "file", name: "report.pdf", bytes: fileBytes(64) },
				{ revalidate: async () => ++readChecks === 1 },
			),
		),
	).toBe("failed");
	expect(readChecks).toBe(2);
	expect(frames).toEqual([]);
	// 上传完成后、被动回复前撤权：已上传的临时素材不被使用。
	let checks = 0;
	const result = await s.adapter.sender.sendMedia(
		mediaInput(
			s.message,
			{ kind: "file", name: "report.pdf", bytes: fileBytes(64) },
			{ revalidate: async () => ++checks <= 2 },
		),
	);
	expect(result).toBe("failed");
	expect(frames.map((frame) => frame.cmd)).toEqual([
		"aibot_upload_media_init",
		"aibot_upload_media_chunk",
		"aibot_upload_media_finish",
	]);
	// 读取的字节与声明的大小不一致时不上传。
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(
				s.message,
				{ kind: "file", name: "report.pdf", bytes: fileBytes(64) },
				{ read: async () => fileBytes(63) },
			),
		),
	).toBe("failed");
	expect(frames).toHaveLength(3);
	const printed = JSON.stringify(logs.map((spy) => spy.mock.calls));
	expect(printed).not.toContain("SENTINEL-MEDIA-ID");
	expect(JSON.stringify(result)).not.toContain("SENTINEL-MEDIA-ID");
	for (const spy of logs) spy.mockRestore();
});

it("AC-2: plans media within the per-conversation and per-bot WeCom rate limits", async () => {
	const s = await admitted();
	provider(s.socket);
	const file = mediaInput(s.message, {
		kind: "file",
		name: "a.pdf",
		bytes: fileBytes(64),
	}).file;
	const first = await s.adapter.sender.planMedia({
		scope: s.message,
		replyHandle: s.message.replyHandle,
		files: Array(40).fill(file),
	});
	// 文本占会话的一条：每会话 30 条/分钟，剩下 29 个媒体。
	expect(first?.filter((plan) => plan === "send")).toHaveLength(29);
	expect(first?.slice(29)).toEqual(Array(11).fill("rate_limited"));
	// 同一会话的另一条消息：会话额度已用完。
	s.socket.send(
		JSON.stringify({
			cmd: "aibot_msg_callback",
			headers: { req_id: "request-same" },
			body: {
				aibotid: "bot-1",
				msgid: "event-same",
				chattype: "group",
				chatid: "group-1",
				from: { userid: "sender-2" },
				msgtype: "text",
				text: { content: "fixture question" },
			},
		}),
	);
	await expect
		.poll(() => s.messages.some((entry) => entry.eventId === "event-same"))
		.toBe(true);
	const same = s.messages.find((entry) => entry.eventId === "event-same");
	if (!same) throw new Error("Missing same-conversation message");
	expect(
		await s.adapter.sender.planMedia({
			scope: same,
			replyHandle: same.replyHandle,
			files: [file],
		}),
	).toEqual(["rate_limited"]);
	// 另一个会话：每个机器人上传 30 次/分钟，只剩 1 次。
	s.socket.send(
		JSON.stringify({
			cmd: "aibot_msg_callback",
			headers: { req_id: "request-other" },
			body: {
				aibotid: "bot-1",
				msgid: "event-other",
				chattype: "group",
				chatid: "group-2",
				from: { userid: "sender-1" },
				msgtype: "text",
				text: { content: "fixture question" },
			},
		}),
	);
	await expect
		.poll(() => s.messages.some((entry) => entry.eventId === "event-other"))
		.toBe(true);
	const other = s.messages.find((entry) => entry.eventId === "event-other");
	if (!other) throw new Error("Missing second message");
	expect(
		await s.adapter.sender.planMedia({
			scope: other,
			replyHandle: other.replyHandle,
			files: [file, file],
		}),
	).toEqual(["send", "rate_limited"]);
	// 不属于本连接或其他会话的路由不支持媒体。
	expect(
		await s.adapter.sender.planMedia({
			scope: { ...s.message, senderId: "other-user" },
			replyHandle: s.message.replyHandle,
			files: [file],
		}),
	).toBeNull();
});

it("returns the planned media quota when the text is not accepted or the reply is planned again", async () => {
	const s = await admitted();
	provider(s.socket, (frame) =>
		frame.cmd === "aibot_respond_msg" ? { errcode: 40008 } : { errcode: 0 },
	);
	const file = mediaInput(s.message, {
		kind: "file",
		name: "a.pdf",
		bytes: fileBytes(64),
	}).file;
	const plan = () =>
		s.adapter.sender.planMedia({
			scope: s.message,
			replyHandle: s.message.replyHandle,
			files: Array(29).fill(file),
		});
	expect((await plan())?.every((entry) => entry === "send")).toBe(true);
	// 同一回复重新规划：先归还上一次的占用，不会被自己的占用挤掉。
	expect((await plan())?.every((entry) => entry === "send")).toBe(true);
	// 文本被企微拒绝：媒体不会发送，额度归还（文本本身仍计一条）。
	expect(
		await s.adapter.sender.send({
			scope: s.message,
			replyHandle: s.message.replyHandle,
			text: "fixture answer",
		}),
	).toBe("failed");
	const again = await plan();
	expect(again?.filter((entry) => entry === "send")).toHaveLength(28);
});

it("uploads a result file whose name is long in UTF-8 but within 255 characters", async () => {
	const s = await admitted();
	const frames = provider(s.socket);
	const name = `${"季度经营分析报告".repeat(12)}.pdf`;
	expect(name.length).toBeLessThanOrEqual(255);
	expect(Buffer.byteLength(name)).toBeGreaterThan(255);
	expect(
		await s.adapter.sender.sendMedia(
			mediaInput(s.message, { kind: "file", name, bytes: fileBytes(64) }),
		),
	).toBe("sent");
	expect(frames[0]?.body).toMatchObject({ filename: name });
});
// #3377：进度帧与媒体共用频率额度：额度只够终态回复时不发进度帧，终态回复照常发送。
it("keeps the remaining conversation quota for the final reply instead of progress (#3377)", async () => {
	const s = await admitted();
	const frames = provider(s.socket);
	const file = mediaInput(s.message, {
		kind: "file",
		name: "a.pdf",
		bytes: fileBytes(64),
	}).file;
	const route = { scope: s.message, replyHandle: s.message.replyHandle };
	const planned = await s.adapter.sender.planMedia({
		...route,
		files: Array(29).fill(file),
	});
	expect(planned?.filter((plan) => plan === "send")).toHaveLength(29);
	expect(
		await s.adapter.sender.update({
			...route,
			text: "执行中 · 已用 3 秒",
			prepare: async () => true,
		}),
	).toBe("queued");
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(frames).toHaveLength(0);
	expect(await s.adapter.sender.send({ ...route, text: "最终答案" })).toBe(
		"sent",
	);
	expect(
		frames.map(
			(frame) =>
				(frame.body.stream as { finish?: boolean } | undefined)?.finish,
		),
	).toEqual([true]);
});

// #3374：同一会话键（机器人、会话类型、单聊或群聊标识、发送者）的帧按收到的顺序逐条受理，
// 媒体下载期间后到的文字不能先受理；不同会话键之间不互相阻塞（工程 Spec §14.2.4）。
it("serializes one session key in arrival order and keeps other keys parallel (#3374)", async () => {
	let releaseImage: () => void = () => {};
	const imageDownloaded = new Promise<void>((resolve) => {
		releaseImage = resolve;
	});
	const timeline: string[] = [];
	const s = await setup({
		async receive(message) {
			timeline.push(`start:${message.eventId}`);
			if (message.eventId === "image-1") await imageDownloaded;
			timeline.push(`end:${message.eventId}`);
		},
	});
	await s.authenticate();
	s.push(
		{
			msgid: "image-1",
			msgtype: "image",
			image: { url: "https://provider.test/media/image-1", aeskey: "k1" },
		},
		"request-image",
	);
	s.push({ msgid: "text-1" }, "request-text");
	// 同群另一位发送者是另一个会话键，单聊同一发送者也是另一个会话键。
	s.push({ msgid: "other-1", from: { userid: "sender-2" } }, "request-other");
	s.push(
		{ msgid: "single-1", chattype: "single", chatid: undefined },
		"request-single",
	);
	await expect
		.poll(() => timeline.filter((entry) => entry.startsWith("end:")).sort())
		.toEqual(["end:other-1", "end:single-1"]);
	// 图片仍在“下载”：同一会话键的文字还没有开始受理。
	expect(timeline).not.toContain("start:text-1");
	releaseImage();
	await expect.poll(() => timeline).toContain("end:text-1");
	expect(timeline.indexOf("start:text-1")).toBeGreaterThan(
		timeline.indexOf("end:image-1"),
	);
});

it("replies busy for frames beyond the per-session bound instead of dropping them (#3374)", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	const s = await setup({
		async receive() {
			await blocked;
		},
	});
	await s.authenticate();
	const replies: { reqId: string; content: string; finish: boolean }[] = [];
	s.socket.on("message", (data) => {
		const frame = JSON.parse(data.toString());
		if (frame.cmd !== "aibot_respond_msg") return;
		replies.push({
			reqId: frame.headers.req_id,
			content: frame.body.stream.content,
			finish: frame.body.stream.finish,
		});
		s.socket.send(JSON.stringify({ headers: frame.headers, errcode: 0 }));
	});
	for (let index = 1; index <= 9; index++)
		s.push({ msgid: `event-${index}` }, `request-${index}`);
	// 第 9 帧超出该会话键的待处理上限：明确回复繁忙，不静默丢弃。
	await expect
		.poll(() => replies)
		.toEqual([
			{ reqId: "request-9", content: "Agent 正忙，请稍后重试", finish: true },
		]);
	await expect.poll(() => s.messages.length).toBe(1);
	release();
	await expect.poll(() => s.messages.length).toBe(8);
	expect(s.messages.map((message) => message.eventId)).toEqual(
		Array.from({ length: 8 }, (_, index) => `event-${index + 1}`),
	);
});

it("keeps the reply lifetime from arrival while a frame waits for its session slot (#3374)", async () => {
	let instant = Date.parse("2026-10-24T08:12:00.000Z");
	let releaseImage: () => void = () => {};
	const imageDownloaded = new Promise<void>((resolve) => {
		releaseImage = resolve;
	});
	const s = await setup({
		now: () => new Date(instant),
		async receive(message) {
			if (message.eventId === "image-1") await imageDownloaded;
		},
	});
	await s.authenticate();
	s.push(
		{
			msgid: "image-1",
			msgtype: "image",
			image: { url: "https://provider.test/media/image-1", aeskey: "k1" },
		},
		"request-image",
	);
	s.push({ msgid: "text-1" }, "request-text");
	await expect.poll(() => s.messages.length).toBe(1);
	// 等文字帧到达并在该会话键的槽位外排队（本地回环，留足余量）。
	await new Promise((resolve) => setTimeout(resolve, 500));
	// 文字在图片“下载”期间到达并等待；放行时时钟已过去 100 秒。
	const arrivedAt = instant;
	instant += 100_000;
	releaseImage();
	await expect.poll(() => s.messages.length).toBe(2);
	expect(s.messages[1]).toMatchObject({
		eventId: "text-1",
		replyExpiresAt: new Date(arrivedAt + 540_000).toISOString(),
	});
	expect(JSON.parse(s.messages[1]?.replyHandle ?? "{}")).toMatchObject({
		expiresAt: new Date(arrivedAt + 540_000).toISOString(),
	});
});

it("sends the active final and authorized media to the original group after its stream expires", async () => {
	let instant = Date.parse("2026-01-01");
	let filesAllowed = false;
	const s = await setup({
		now: () => new Date(instant),
		readActiveResultEvidence: async (target) => ({
			...target,
			channelRevision: "rev1",
			scope: {
				agentId: "agent-1",
				bindingReference: "binding-1",
				kind: "wecom_bot",
				senderId: "sender-1",
				peerId: "group-1",
				conversationType: "group",
				threadId: null,
			},
			status: target.kind === "text" || filesAllowed ? "available" : "unknown",
			evidenceReference: "fixture-record",
			verifiedAt: "2025-12-01",
			validUntil: "2026-02-01",
			maxBytes: 20480,
			perMinute: 30,
			perHour: 1000,
		}),
	});
	await s.authenticate();
	s.push();
	await expect.poll(() => s.messages.length).toBe(1);
	const message = s.messages[0]!;
	const input = {
		scope: message,
		replyHandle: message.replyHandle,
		text: "final",
		revalidate: async () => true,
	};
	instant += 600000;
	s.push({ chatid: "group-2", msgid: "new-event" }, "new-request");
	await expect.poll(() => s.messages.length).toBe(2);
	const frames = provider(s.socket);
	expect(await s.adapter.sender.send(input)).toBe("expired_unaccepted");
	expect(
		await s.adapter.sender.send({ ...input, activeChannelRevision: "old" }),
	).toBe("failed");
	expect(
		await s.adapter.sender.send({
			...input,
			scope: s.messages[1]!,
			activeChannelRevision: "rev1",
		}),
	).toBe("failed");
	expect(
		await s.adapter.sender.send({ ...input, activeChannelRevision: "rev1" }),
	).toBe("sent");
	const file = mediaInput(
		message,
		{ name: "result.pdf", kind: "file", bytes: fileBytes(64) },
		{ activeChannelRevision: "rev1" },
	);
	expect(await s.adapter.sender.sendMedia(file)).toBe("failed");
	filesAllowed = true;
	expect(
		await s.adapter.sender.planMedia({
			...input,
			activeChannelRevision: "rev1",
			files: [file.file],
		}),
	).toEqual(["send"]);
	expect(await s.adapter.sender.sendMedia(file)).toBe("sent");
	const sent = frames.filter((f) => f.cmd === "aibot_send_msg");
	expect(sent.map((f) => f.body)).toEqual([
		{ chatid: "group-1", msgtype: "markdown", markdown: { content: "final" } },
		{
			chatid: "group-1",
			msgtype: "file",
			file: { media_id: "SENTINEL-MEDIA-ID" },
		},
	]);
	expect(sent.map((f) => f.headers.req_id)).not.toContain("request-1");
	expect(sent.map((f) => f.headers.req_id)).not.toContain("new-request");
	expect(
		await s.adapter.sender.send({
			...input,
			activeChannelRevision: "rev1",
			revalidate: async () => {
				s.revoke();
				return false;
			},
		}),
	).toBe("retry_unsubmitted");
	expect(frames.filter((f) => f.cmd === "aibot_send_msg")).toEqual(sent);
});
it.each([
	[1, 1000],
	[30, 1],
])(
	"keeps one active text slot when files have a higher limit (%i/min, %i/hour)",
	async (perMinute, perHour) => {
		const s = await setup({
			readActiveResultEvidence: async (target) => ({
				...target,
				status: "available",
				evidenceReference: "fixture-record",
				verifiedAt: "2020-01-01",
				validUntil: "2099-01-01",
				maxBytes: 20480,
				perMinute: target.kind === "text" ? perMinute : 30,
				perHour: target.kind === "text" ? perHour : 1000,
			}),
		});
		await s.authenticate();
		s.push();
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0]!;
		const frames = provider(s.socket);
		const file = mediaInput(message, {
			name: "answer.pdf",
			kind: "file",
			bytes: fileBytes(64),
		});
		const input = {
			scope: message,
			replyHandle: message.replyHandle,
			activeChannelRevision: "rev1",
		};
		const plans = await s.adapter.sender.planMedia({
			...input,
			files: [file.file],
		});
		const outcome = await s.adapter.sender.send({
			...input,
			text: "final",
			revalidate: async () => true,
		});
		expect({
			plans,
			outcome,
			sends: frames.filter((frame) => frame.cmd === "aibot_send_msg").length,
		}).toEqual({ plans: ["rate_limited"], outcome: "sent", sends: 1 });
	},
);
it.each(["withdrawn", "rejected"] as const)(
	"returns unused media slots after the active text is %s",
	async (failure) => {
		let available = true;
		const s = await setup({
			readActiveResultEvidence: async (target) => ({
				...target,
				status: available ? "available" : "unknown",
				evidenceReference: "fixture-record",
				verifiedAt: "2020-01-01",
				validUntil: "2099-01-01",
				maxBytes: 20480,
				perMinute: 3,
				perHour: 1000,
			}),
		});
		await s.authenticate();
		s.push();
		s.push({ msgid: "another" }, "another-request");
		await expect.poll(() => s.messages.length).toBe(2);
		const [first, next] = s.messages as [WecomMessageV1, WecomMessageV1];
		const frames = provider(s.socket, () => ({ errcode: 45009 }));
		const file = mediaInput(first, {
			name: "answer.pdf",
			kind: "file",
			bytes: fileBytes(64),
		}).file;
		const plan = (scope: WecomMessageV1) =>
			s.adapter.sender.planMedia({
				scope,
				replyHandle: scope.replyHandle,
				activeChannelRevision: "rev1",
				files: [file, file],
			});
		expect(await plan(first)).toEqual(["send", "send"]);
		available = failure !== "withdrawn";
		expect(
			await s.adapter.sender.send({
				scope: first,
				replyHandle: first.replyHandle,
				activeChannelRevision: "rev1",
				text: "final",
				revalidate: async () => true,
			}),
		).toBe("failed");
		expect(
			frames.filter((frame) => frame.cmd === "aibot_send_msg"),
		).toHaveLength(failure === "withdrawn" ? 0 : 1);
		available = true;
		expect(await plan(next)).toEqual([
			"send",
			failure === "withdrawn" ? "send" : "rate_limited",
		]);
	},
);
it.each([
	[6000, "unknown"],
	[45009, "failed"],
	[null, "unknown"],
] as const)(
	"records active ACK %s using only its dedicated request",
	async (errcode, result) => {
		const s = await setup({
			readActiveResultEvidence: async (target) => ({
				...target,
				status: "available",
				evidenceReference: "fixture-record",
				verifiedAt: "2020-01-01",
				validUntil: "2099-01-01",
				maxBytes: 1024,
				perMinute: 30,
				perHour: 1000,
			}),
		});
		await s.authenticate();
		s.push({ chattype: "single" });
		await expect.poll(() => s.messages.length).toBe(1);
		const message = s.messages[0]!;
		const frames = provider(s.socket, (frame) => {
			if (frame.cmd === "aibot_send_msg" && errcode === null) {
				s.socket.terminate();
				return null;
			}
			return { errcode };
		});
		expect(
			await s.adapter.sender.send({
				scope: message,
				replyHandle: message.replyHandle,
				text: "final",
				activeChannelRevision: "rev1",
				revalidate: async () => true,
			}),
		).toBe(result);
		const calls = frames.filter((f) => f.cmd === "aibot_send_msg");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.body.chatid).toBe("sender-1");
	},
);
