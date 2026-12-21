import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fstatSync } from "node:fs";
import { lstat, readFile, statfs } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { guardedStream, isPaseoStdioControlOpen, paseoStdioSocketFd } from "./peer.mjs";
import { protectPaseoStdioProcess } from "./protection.mjs";
import { paseoP3Launcher, paseoP3RelayPath, paseoStdioRelayCommand, verifyPaseoP3StdioRelay } from "./verify.mjs";

const mount = "/run/paseo-stdio";
const endpoint = `${mount}/p3.sock`;
const require = createRequire("/app/package.json");
const POLLRDHUP = 0x2000;
const controlEvents = ["end", "finish", "close", "error"] as const;
const usedPermits = new WeakSet<AbortSignal>();
export const paseoP3ServerName = "agent-infra-connection";
export const paseoP3ToolAlias = /^mcp_[a-f0-9]{32}$/;
export const paseoP3PiToolKey = "AGENT_INFRA_PASEO_P3_PI_TOOLS";

type Launch = {
	originalPermit: AbortSignal;
	originalControl: Socket;
	sourceRevision: string;
	assertProtectedLayout(): boolean | Promise<boolean>;
	onPeer(peer: Readonly<{ instance: string; stream: Duplex }>): void | Promise<void>;
};

function unavailable() {
	return new Error("RUNTIME_PASEO_P3_STDIO_UNAVAILABLE");
}

/** Observe EOF independently of paused or backpressured reads on the accepted socket. */
function watchPeer(socket: Socket, close: () => void) {
	const fd = paseoStdioSocketFd(socket);
	if (fd === undefined) throw unavailable();
	const identity = fstatSync(fd, { bigint: true });
	if (!identity.isSocket()) throw unavailable();
	const koffi: typeof import("koffi") = require("koffi");
	const libc = koffi.load("libc.so.6");
	try {
		const poll = libc.func("int poll(void *fds, unsigned long count, int timeout)");
		const descriptor = Buffer.alloc(8);
		descriptor.writeInt32LE(fd);
		descriptor.writeInt16LE(POLLRDHUP, 4);
		const open = () => {
			if (socket.destroyed || paseoStdioSocketFd(socket) !== fd) return false;
			try {
				const current = fstatSync(fd, { bigint: true });
				return current.dev === identity.dev && current.ino === identity.ino &&
					poll(descriptor, 1, 0) === 0;
			} catch {
				return false;
			}
		};
		const watcher = setInterval(() => {
			if (!open()) close();
		}, 25).unref();
		return {
			open,
			stop() {
				clearInterval(watcher);
				libc.unload();
			},
		};
	} catch {
		libc.unload();
		throw unavailable();
	}
}

export function paseoP3StdioDeclaration() {
	return {
		[paseoP3ServerName]: {
			type: "stdio" as const,
			command: paseoP3Launcher,
			args: ["--chdir=/", "-i", "--", paseoStdioRelayCommand, "--disable-sigusr1", paseoP3RelayPath],
			env: {},
		},
	};
}

export function isPaseoP3StdioDeclaration(value: unknown) {
	return isDeepStrictEqual(value, paseoP3StdioDeclaration());
}

/** The SDK puts these exact approved aliases in the Pi parent, never in the relay. */
export function paseoP3PiToolEnvironment(aliases: readonly string[]) {
	if (!Array.isArray(aliases) || aliases.length > 32 ||
		!aliases.every((alias) => typeof alias === "string" && paseoP3ToolAlias.test(alias)))
		throw unavailable();
	return { [paseoP3PiToolKey]: [...new Set(aliases)].join(",") };
}

/** One listener per dedicated Session mount. The caller owns the original authorization. */
export async function preparePaseoP3StdioLaunch({
	originalPermit, originalControl, sourceRevision, assertProtectedLayout, onPeer,
}: Launch) {
	const controlLive = () => isPaseoStdioControlOpen(originalControl);
	if (!(originalPermit instanceof AbortSignal) || originalPermit.aborted ||
		usedPermits.has(originalPermit) || !controlLive() ||
		typeof assertProtectedLayout !== "function" || typeof onPeer !== "function")
		throw unavailable();
	usedPermits.add(originalPermit);
	protectPaseoStdioProcess();
	const [directory, filesystem, mounts] = await Promise.all([
		lstat(mount), statfs(mount), readFile("/proc/self/mountinfo", "utf8"),
	]);
	if (!directory.isDirectory() || directory.uid !== 1000 || (directory.mode & 0o777) !== 0o700 ||
		filesystem.type !== 0x01021994 || !mounts.split("\n").some((line) => line.split(" ")[4] === mount) ||
		(await assertProtectedLayout()) !== true)
		throw unavailable();
	await verifyPaseoP3StdioRelay(sourceRevision);
	if (originalPermit.aborted || !controlLive()) throw unavailable();

	let peer: Socket | undefined;
	let stream: Duplex | undefined;
	let observation: ReturnType<typeof watchPeer> | undefined;
	let ended = false;
	const closed = Promise.withResolvers<void>();
	const live = () => !ended && !originalPermit.aborted && controlLive() && observation?.open() !== false;
	const close = () => {
		if (ended) return;
		ended = true;
		originalPermit.removeEventListener("abort", close);
		for (const event of controlEvents) originalControl.removeListener(event, close);
		observation?.stop();
		stream?.destroy();
		peer?.destroy();
		server.close(() => closed.resolve());
	};
	const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
		socket.on("error", () => {
			if (peer === socket) close();
			else socket.destroy();
		});
		if (peer || !live()) {
			socket.destroy();
			return;
		}
		peer = socket;
		try {
			observation = watchPeer(socket, close);
		} catch {
			close();
			return;
		}
		const channel = guardedStream(socket, live, close);
		stream = channel.stream;
		stream.on("error", close);
		stream.once("close", close);
		// An EOF retires this p3 lease even if the local write half stays open.
		socket.once("end", close);
		socket.once("close", close);
		void Promise.resolve()
			.then(() => {
				if (!live()) throw unavailable();
				return onPeer(Object.freeze({ instance: randomUUID(), stream: channel.stream }));
			})
			.then(() => {
				if (!live()) throw unavailable();
				channel.release();
			})
			.catch(close);
	});
	server.on("error", close);
	originalPermit.addEventListener("abort", close, { once: true });
	for (const event of controlEvents) originalControl.once(event, close);
	try {
		const listening = once(server, "listening", { signal: originalPermit });
		server.listen(endpoint);
		await Promise.race([listening, closed.promise]);
		if (!live()) throw unavailable();
		return { close, closed: closed.promise };
	} catch {
		close();
		throw unavailable();
	}
}
