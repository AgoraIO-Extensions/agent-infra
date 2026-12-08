import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import { expect, it, onTestFinished } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { maintenanceSshEndpoint } from "./maintenance-terminal-ssh.js";

it("redeems a creator's login once and resizes the same Worker PTY over SSH", async () => {
	const worker = createServer();
	const wss = new WebSocketServer({ server: worker });
	const clients: ssh2.Client[] = [];
	let sshListener:
		| ReturnType<ReturnType<typeof maintenanceSshEndpoint>["start"]>
		| undefined;
	onTestFinished(async () => {
		const sshClosed = sshListener && once(sshListener.server, "close");
		const wssClosed = once(wss, "close");
		for (const client of clients) client.destroy();
		sshListener?.close();
		for (const peer of wss.clients) peer.terminate();
		wss.close();
		await Promise.all([sshClosed, wssClosed, worker[Symbol.asyncDispose]()]);
	});
	const listening = once(wss, "listening");
	worker.listen(0, "127.0.0.1");
	await listening;
	const sizes: unknown[] = [];
	wss.on("connection", (ws) => {
		ws.on("message", (data, binary) => {
			if (binary) ws.send(data);
			else sizes.push(JSON.parse(data.toString()));
		});
		ws.send("ready");
	});
	const scope = { agentId: "sample", actorId: "creator" };
	let stored = "";
	let allowed = true;
	// Use Node's PEM encoder to avoid ssh2's Ed25519 leading-zero truncation.
	const { privateKey } = generateKeyPairSync("ec", {
		namedCurve: "prime256v1",
	});
	const ssh = maintenanceSshEndpoint(
		{
			host: "localhost",
			publicPort: 2222,
			listenPort: 0,
			hostKey: Buffer.from(privateKey.export({ type: "sec1", format: "pem" })),
		},
		{
			issue: async (v) => {
				stored = v.tokenDigest;
			},
			redeem: async (digest) => {
				if (stored !== digest) return null;
				stored = "";
				return scope;
			},
			current: async () => (allowed ? "directory" : null),
		},
		{
			publicOrigin: "https://example.test",
			connect: () =>
				new WebSocket(
					`ws://127.0.0.1:${(worker.address() as AddressInfo).port}`,
				),
		},
	);
	const listener = ssh.start("127.0.0.1");
	sshListener = listener;
	await once(listener.server, "listening");
	const login = await ssh.issue(scope);
	const dial = () => {
		const client = new ssh2.Client();
		clients.push(client);
		client.on("error", () => client.destroy());
		client.connect({
			host: "127.0.0.1",
			port: (listener.server.address() as AddressInfo).port,
			username: "maintenance",
			password: login.password,
			hostVerifier: (key: Buffer) =>
				`SHA256:${requireHash(key)}` === login.fingerprint,
			readyTimeout: 3000,
		});
		return client;
	};
	function requireHash(data: Buffer) {
		return createHash("sha256")
			.update(data)
			.digest("base64")
			.replace(/=+$/, "");
	}
	const client = dial();
	await once(client, "ready");
	const channel = await new Promise<ssh2.ClientChannel>((ok, no) =>
		client.shell({ term: "xterm", cols: 90, rows: 28 }, (error, stream) =>
			error ? no(error) : ok(stream),
		),
	);
	await expect.poll(() => sizes).toContainEqual({ cols: 90, rows: 28 });
	const received = once(channel, "data");
	channel.write("test");
	expect((await received)[0].toString()).toBe("test");
	channel.setWindow(32, 100, 0, 0);
	await expect.poll(() => sizes).toContainEqual({ cols: 100, rows: 32 });
	await expect(once(dial(), "ready")).rejects.toThrow(
		"All configured authentication methods failed",
	);
	const disconnected = once(client, "close");
	allowed = false;
	await disconnected;
});
