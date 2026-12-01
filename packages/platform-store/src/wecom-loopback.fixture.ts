import { once } from "node:events";
import { type WebSocket, WebSocketServer } from "ws";

type LoopbackFrame = {
	cmd: string;
	headers: { req_id: string };
	body: Record<string, unknown>;
};

export async function startWecomLoopback(
	ack?: (frame: LoopbackFrame) => Record<string, unknown> | null,
) {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("No loopback address");
	const connections = new Map<string, WebSocket[]>();
	const replies: {
		socket: WebSocket;
		requestId: string;
		stream: { id: string; content: string; finish: boolean };
	}[] = [];
	server.on("connection", (socket) => {
		socket.on("message", (raw) => {
			const frame = JSON.parse(raw.toString());
			if (frame.cmd === "aibot_subscribe") {
				const id = frame.body.bot_id;
				connections.set(id, [...(connections.get(id) ?? []), socket]);
			} else if (frame.cmd === "aibot_respond_msg") {
				replies.push({
					socket,
					requestId: frame.headers.req_id,
					stream: frame.body.stream,
				});
			}
			const response = ack ? ack(frame) : {};
			if (response !== null)
				socket.send(
					JSON.stringify({ headers: frame.headers, errcode: 0, ...response }),
				);
		});
	});
	return {
		endpoint: `ws://127.0.0.1:${address.port}`,
		connections,
		replies,
		push(
			botId: string,
			sender: string,
			requestId: string,
			messageId: string,
			body: Record<string, unknown> = {},
		) {
			const socket = connections.get(botId)?.at(-1);
			if (!socket) throw new Error("No subscribed socket");
			socket.send(
				JSON.stringify({
					cmd: "aibot_msg_callback",
					headers: { req_id: requestId },
					body: {
						aibotid: botId,
						msgid: messageId,
						chattype: "group",
						chatid: "group",
						from: { userid: sender },
						msgtype: "text",
						text: { content: "fixture" },
						...body,
					},
				}),
			);
			return socket;
		},
		async close() {
			for (const socket of server.clients) socket.terminate();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
