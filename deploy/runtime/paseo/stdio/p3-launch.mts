import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, readFile, statfs } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { guardedStream } from "./peer.mjs";
import { protectPaseoStdioProcess } from "./protection.mjs";
import { paseoP3Launcher, paseoP3RelayPath, paseoStdioRelayCommand, verifyPaseoP3StdioRelay } from "./verify.mjs";

const mount = "/run/paseo-stdio";
const endpoint = `${mount}/p3.sock`;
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
	const controlLive = () => originalControl instanceof Socket &&
		!originalControl.pending && !originalControl.destroyed &&
		originalControl.readyState === "open" && !originalControl.readableEnded && !originalControl.writableFinished;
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
	let ended = false;
	const closed = Promise.withResolvers<void>();
	const live = () => !ended && !originalPermit.aborted && controlLive();
	const close = () => {
		if (ended) return;
		ended = true;
		originalPermit.removeEventListener("abort", close);
		for (const event of controlEvents) originalControl.removeListener(event, close);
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
		const channel = guardedStream(socket, live, close);
		stream = channel.stream;
		stream.on("error", close);
		stream.once("close", close);
		socket.once("close", (hadError) => {
			if (hadError || !socket.readableEnded || !socket.writableFinished) close();
		});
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
