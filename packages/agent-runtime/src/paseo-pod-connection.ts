import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { type Duplex, duplexPair } from "node:stream";
import { z } from "zod";

export type PaseoPodConnectionPeer = Readonly<{
	instance: string;
	stream: Duplex;
}>;
export const paseoPodConnectionServer = "agent-infra-connection";
export const paseoPodConnectionAlias = /^mcp_[a-f0-9]{32}$/;

export function openCodePaseoConnectionTool(alias: string) {
	return `${paseoPodConnectionServer}_${alias}`;
}

export function paseoConnectionProviderTool(
	provider: "codex" | "claude" | "pi" | "opencode",
	alias: string,
) {
	if (provider === "opencode") return openCodePaseoConnectionTool(alias);
	if (provider === "codex") return `${paseoPodConnectionServer}.${alias}`;
	const qualified = `mcp__${paseoPodConnectionServer}__${alias}`;
	if (provider === "claude") return qualified;
	const suffix = createHash("sha256")
		.update(`${paseoPodConnectionServer}\0${alias}`)
		.digest("hex")
		.slice(0, 8);
	return `${qualified.slice(0, 55)}_${suffix}`;
}

const instanceSchema = z.uuid();
const rejected = () => new Error("RUNTIME_PASEO_POD_CONNECTION_UNAVAILABLE");

function retire(signal: AbortSignal, ...streams: readonly Duplex[]) {
	const retired = new AbortController();
	const close = () => {
		if (retired.signal.aborted) return;
		retired.abort();
		signal.removeEventListener("abort", close);
		for (const stream of streams) stream.destroy();
	};
	for (const stream of streams) {
		stream.once("end", close);
		stream.once("finish", close);
		stream.once("close", close);
		stream.on("error", close);
	}
	signal.addEventListener("abort", close, { once: true });
	if (signal.aborted || streams.some((stream) => stream.destroyed)) close();
	return { close, signal: retired.signal };
}

async function readPrefix(socket: Socket, size: number, signal: AbortSignal) {
	while (!signal.aborted) {
		const data = socket.read(size) as Buffer | null;
		if (data) return data.toString("latin1");
		await once(socket, "readable", { signal });
	}
	throw rejected();
}

/** The Host listens before giving the companion its original launch permit. */
export async function listenPaseoPodConnectionV1(
	path: string,
	signal: AbortSignal,
	onPeer: (peer: PaseoPodConnectionPeer) => void | Promise<void>,
) {
	signal.throwIfAborted();
	const connected = Promise.withResolvers<boolean>();
	const closed = Promise.withResolvers<void>();
	let closePeer: (() => void) | undefined;
	let ended = false;
	const close = () => {
		if (ended) return;
		ended = true;
		signal.removeEventListener("abort", close);
		closePeer?.();
		if (server.listening) server.close();
		connected.resolve(false);
		closed.resolve();
	};
	const server = createServer(
		{ allowHalfOpen: true, pauseOnConnect: true },
		(socket) => {
			if (ended || closePeer) {
				socket.destroy();
				return;
			}
			const [host, relay] = duplexPair();
			const peer = retire(signal, socket, host, relay);
			closePeer = peer.close;
			peer.signal.addEventListener("abort", close, { once: true });
			if (peer.signal.aborted) {
				close();
				return;
			}
			server.close();
			connected.resolve(true);
			void (async () => {
				const instance = instanceSchema.parse(
					await readPrefix(socket, 36, peer.signal),
				);
				await onPeer({ instance, stream: host });
				peer.signal.throwIfAborted();
				socket.write("R");
				socket.pipe(relay).pipe(socket);
			})().catch(close);
		},
	);
	server.on("error", close);
	try {
		const listening = once(server, "listening", { signal });
		server.listen(path);
		await listening;
		await chmod(path, 0o600);
		signal.addEventListener("abort", close, { once: true });
		signal.throwIfAborted();
		return { connected: connected.promise, closed: closed.promise, close };
	} catch (error) {
		close();
		throw error;
	}
}

/** Carry only the original relay's bytes once the Host registers its instance. */
export async function bridgePaseoPodConnectionV1(
	socket: Socket,
	{ instance, stream }: PaseoPodConnectionPeer,
	signal: AbortSignal,
) {
	const peer = retire(signal, socket, stream);
	try {
		peer.signal.throwIfAborted();
		socket.write(instanceSchema.parse(instance));
		if ((await readPrefix(socket, 1, peer.signal)) !== "R") throw rejected();
		peer.signal.throwIfAborted();
		stream.pipe(socket).pipe(stream);
	} catch (error) {
		peer.close();
		throw error;
	}
}
