import { once } from "node:events";
import type { BigIntStats, Stats } from "node:fs";
import {
	closeSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	statfsSync,
	statSync,
	writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, Socket } from "node:net";
import { constants } from "node:os";
import { Duplex } from "node:stream";
import { clearInterval, setInterval } from "node:timers";
import type { LibraryHandle } from "koffi";
import { areConnectedUnixStreamEnds } from "./socket-pair.mjs";
import { protectPaseoStdioProcess } from "./protection.mjs";
import { paseoStdioRelayCommand, verifyPaseoStdioRelay } from "./verify.mjs";

const require = createRequire("/app/package.json");
const mount = "/run/paseo-stdio";
const endpoint = `${mount}/mcp.sock`;
const TMPFS_MAGIC = 0x01021994;
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const POLLIN = 1;
const controlEndEvents = ["end", "finish", "close", "error"] as const;

function unavailable() {
	return new Error("RUNTIME_PASEO_STDIO_PEER_UNAVAILABLE");
}

export function isPaseoStdioControlOpen(control: Socket) {
	return control instanceof Socket && !control.pending && !control.destroyed &&
		control.readyState === "open" && !control.readableEnded && !control.writableEnded;
}

export function paseoStdioSocketFd(socket: Socket) {
	// The pinned Node runtime has no public Unix peer descriptor accessor.
	const fd: unknown = (socket as Socket & { _handle?: { fd?: unknown } })._handle?.fd;
	return typeof fd === "number" && Number.isInteger(fd) && fd >= 0 ? fd : undefined;
}

function processId(fd: number) {
	const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
	return Number(/^Pid:\s+(\d+)$/m.exec(info)?.[1]);
}

function parentId(pid: number) {
	const status = readFileSync(`/proc/${pid}/status`, "utf8");
	return Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]);
}

function nativeEnd(pid: number | "self", fd: number) {
	const path = `/proc/${pid}/fd/${fd}`;
	const descriptor = statSync(path, { bigint: true });
	const flags = readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8");
	const mode = /^flags:\s+([0-7]+)$/m.exec(flags)?.[1];
	if (mode === undefined) throw unavailable();
	const link = readlinkSync(path);
	return {
		descriptor,
		access: Number.parseInt(mode, 8) & 3,
		kind:
			descriptor.isFIFO() && link === `pipe:[${descriptor.ino}]`
				? "pipe"
				: descriptor.isSocket() && link === `socket:[${descriptor.ino}]`
					? "socket"
					: undefined,
	} as const;
}

function sameObject(left: Stats | BigIntStats, right: Stats | BigIntStats) {
	return left.dev === right.dev && left.ino === right.ino;
}

function matchesPipe(
	writer: ReturnType<typeof nativeEnd>,
	reader: ReturnType<typeof nativeEnd>,
) {
	return (
		writer.kind === "pipe" &&
		writer.access === 1 &&
		reader.kind === "pipe" &&
		reader.access === 0 &&
		sameObject(writer.descriptor, reader.descriptor)
	);
}

function matchesNativeStdio(
	libc: LibraryHandle,
	writer: ReturnType<typeof nativeEnd>,
	reader: ReturnType<typeof nativeEnd>,
) {
	return (
		matchesPipe(writer, reader) ||
		(writer.kind === "socket" &&
			writer.access === 2 &&
			reader.kind === "socket" &&
			reader.access === 2 &&
			areConnectedUnixStreamEnds(
				libc,
				writer.descriptor.ino,
				reader.descriptor.ino,
			))
	);
}

function protectedProcess(pid: number | "self") {
	const fdDirectory = statSync(`/proc/${pid}/fd`);
	return fdDirectory.uid === 0 && (fdDirectory.mode & 0o077) === 0;
}

type Launch = {
	harness: number;
	relay: number;
	harnessInputWriter: number;
	harnessOutputReader: number;
	startGate: number;
	originalPermit: AbortSignal;
	originalControl: Socket;
	sourceRevision: string;
	assertProtectedLayout: () => boolean | Promise<boolean>;
	onPeer: (stream: Duplex) => void | Promise<void>;
};

export function guardedStream(
	socket: Socket,
	live: () => boolean,
	revoke: () => void,
) {
	socket.pause();
	let active = false;
	let waitingToRead = false;
	class GuardedDuplex extends Duplex {
		override read(size?: number): Buffer | null {
			// Node may keep readable bytes in a destroyed stream's buffer.
			return live() ? super.read(size) : null;
		}
	}
	const stream = new GuardedDuplex({
		allowHalfOpen: true,
		read() {
			if (!live()) revoke();
			else if (active) socket.resume();
			else waitingToRead = true;
		},
		write(chunk: Buffer, encoding, callback) {
			if (!active || !live()) {
				revoke();
				callback(unavailable());
				return;
			}
			socket.write(chunk, encoding, callback);
		},
		final(callback) {
			if (!active || !live()) {
				revoke();
				callback(unavailable());
				return;
			}
			socket.end(callback);
		},
		destroy(error, callback) {
			socket.destroy();
			callback(error);
		},
	});
	socket.on("data", (chunk: Buffer) => {
		if (!active || !live()) revoke();
		else if (!stream.push(chunk)) socket.pause();
	});
	socket.once("end", () => stream.push(null));
	stream.cork();
	return {
		stream,
		release() {
			active = true;
			if (waitingToRead) socket.resume();
			stream.uncork();
		},
	};
}

/**
 * Takes the two pidfds and the write end of the private launch pipe from the
 * original protected MCP launch. Check the actual Harness/relay pipe ends
 * while the trusted launcher still withholds tool execution. The caller must
 * protect the original Harness and verify the tool boundary before activation.
 */
export async function preparePaseoStdioPeer({
	harness,
	relay,
	harnessInputWriter,
	harnessOutputReader,
	startGate,
	originalPermit,
	originalControl,
	sourceRevision,
	assertProtectedLayout,
	onPeer,
}: Launch) {
	const handles = [harness, relay, startGate];
	if (
		handles.some((fd) => !Number.isInteger(fd) || fd < 3) ||
		new Set(handles).size !== handles.length
	) {
		throw unavailable();
	}

	let libc: LibraryHandle | undefined;
	let server: Server | undefined;
	let admitted: Socket | undefined;
	let stream: Duplex | undefined;
	let originalSocket: Stats | undefined;
	let watcher: ReturnType<typeof setInterval> | undefined;
	let terminateRelay: (() => void) | undefined;
	let closed = false;
	let activating = false;
	let gate: number | undefined = startGate;

	function closeGate() {
		if (gate === undefined) return;
		const fd = gate;
		gate = undefined;
		closeSync(fd);
	}

	async function verifyLayout() {
		const directory = lstatSync(mount);
		const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
		if (
			!directory.isDirectory() ||
			directory.uid !== 1000 ||
			(directory.mode & 0o777) !== 0o700 ||
			statfsSync(mount).type !== TMPFS_MAGIC ||
			!mounts.some((line) => line.split(" ")[4] === mount) ||
			(await assertProtectedLayout()) !== true
		)
			throw unavailable();
	}

	const controlLive = () => isPaseoStdioControlOpen(originalControl);

	const live = () => !closed && !originalPermit.aborted && controlLive();
	const close = () => seal(true);

	function seal(revoked: boolean) {
		if (closed) return;
		closed = true;
		if (originalPermit instanceof AbortSignal)
			originalPermit.removeEventListener("abort", close);
		if (originalControl instanceof Socket) {
			for (const event of controlEndEvents)
				originalControl.removeListener(event, close);
		}
		clearInterval(watcher);
		stream?.destroy();
		admitted?.destroy();
		server?.close();
		if (revoked) terminateRelay?.();
		for (const fd of [gate, relay, harness]) {
			if (fd === undefined) continue;
			try {
				closeSync(fd);
			} catch {
				// A failed close must not prevent retiring the other handles.
			}
		}
		gate = undefined;
		libc?.unload();
	}

	try {
		if (
			!(originalPermit instanceof AbortSignal) ||
			typeof assertProtectedLayout !== "function" ||
			typeof onPeer !== "function" ||
			!controlLive() ||
			!protectedProcess("self")
		)
			throw unavailable();
		protectPaseoStdioProcess();
		originalPermit.throwIfAborted();
		await verifyLayout();
		const relayProgram = await verifyPaseoStdioRelay(sourceRevision);
		originalPermit.throwIfAborted();
		const koffi: typeof import("koffi") = require("koffi");
		libc = koffi.load("libc.so.6");
		const getsockopt = libc.func(
			"int getsockopt(int fd, int level, int name, void *value, void *size)",
		);
		const poll = libc.func(
			"int poll(void *fds, unsigned long count, int timeout)",
		);
		const signalRelay = libc.func(
			"int pidfd_send_signal(int pidfd, int signal, void *info, unsigned int flags)",
		);
		const harnessPid = processId(harness);
		const relayPid = processId(relay);

		function alive(fd: number) {
			const pollfd = Buffer.alloc(8);
			pollfd.writeInt32LE(fd);
			pollfd.writeInt16LE(POLLIN, 4);
			return poll(pollfd, 1, 0) === 0;
		}

		const originalProcesses = () =>
			alive(relay) && alive(harness) && parentId(relayPid) === harnessPid;
		if (
			!(harnessPid > 1 && relayPid > 1) ||
			!Number.isInteger(harnessInputWriter) ||
			!Number.isInteger(harnessOutputReader) ||
			harnessInputWriter < 3 ||
			harnessOutputReader < 3 ||
			!originalProcesses() ||
			readlinkSync(`/proc/${relayPid}/exe`) !== paseoStdioRelayCommand ||
			readlinkSync(`/proc/${relayPid}/cwd`) !== "/" ||
			readFileSync(`/proc/${relayPid}/cmdline`, "utf8") !==
				[paseoStdioRelayCommand, "--disable-sigusr1", relayProgram, ""].join("\0") ||
			readFileSync(`/proc/${relayPid}/environ`).length !== 0 ||
			!matchesNativeStdio(
				libc,
				nativeEnd(harnessPid, harnessInputWriter),
				nativeEnd(relayPid, 0),
			) ||
			!matchesNativeStdio(
				libc,
				nativeEnd(relayPid, 1),
				nativeEnd(harnessPid, harnessOutputReader),
			) ||
			!matchesPipe(nativeEnd("self", startGate), nativeEnd(relayPid, 3)) ||
			!originalProcesses()
		)
			throw unavailable();
		if (signalRelay(relay, 0, null, 0) !== 0) throw unavailable();
		terminateRelay = () => {
			signalRelay(relay, constants.signals.SIGKILL, null, 0);
		};

		function trustedPeer(socket: Socket) {
			const fd = paseoStdioSocketFd(socket);
			if (fd === undefined || !originalSocket) return false;
			const peer = Buffer.alloc(12);
			const size = Buffer.alloc(4);
			size.writeUInt32LE(peer.length);
			const current = lstatSync(endpoint);
			// This fresh listener did not exist before the expected relay was
			// pinned. A different process could not have held its live PID.
			return (
				current.isSocket() &&
				sameObject(current, originalSocket) &&
				getsockopt(fd, SOL_SOCKET, SO_PEERCRED, peer, size) === 0 &&
				size.readUInt32LE() === peer.length &&
				peer.readInt32LE(0) === relayPid &&
				peer.readUInt32LE(4) === 1000 &&
				peer.readUInt32LE(8) === 1000 &&
				live() &&
				originalProcesses() &&
				protectedProcess(harnessPid) &&
				protectedProcess(relayPid)
			);
		}

		originalPermit.addEventListener("abort", close, { once: true });
		for (const event of controlEndEvents) originalControl.once(event, close);
		if (!live()) throw unavailable();
		return {
			close,
			async activate() {
				if (closed || activating) throw unavailable();
				activating = true;
				try {
					await verifyLayout();
					if (!live() || !originalProcesses() || !protectedProcess(harnessPid))
						throw unavailable();
					server = createServer(
						{ allowHalfOpen: true, pauseOnConnect: true },
						async (socket) => {
							socket.on("error", () => {
								if (socket === admitted) close();
								else socket.destroy();
							});
							try {
								if (closed || admitted || !trustedPeer(socket)) {
									socket.destroy();
									return;
								}
								admitted = socket;
								socket.once("close", (hadError) => {
									if (
										hadError ||
										!socket.readableEnded ||
										!socket.writableFinished
									)
										close();
								});
								const channel = guardedStream(socket, live, close);
								stream = channel.stream;
								stream.once("close", () => {
									const { readableEnded, writableFinished, errored } =
										channel.stream;
									seal(!readableEnded || !writableFinished || Boolean(errored));
								});
								await onPeer(stream);
								await verifyLayout();
								if (
									!live() ||
									gate === undefined ||
									socket.destroyed ||
									!trustedPeer(socket)
								)
									throw unavailable();
								if (writeSync(gate, Buffer.from([0x52])) !== 1)
									throw unavailable();
								closeGate();
								channel.release();
							} catch {
								socket.destroy();
								close();
							}
						},
					);
					server.maxConnections = 8;
					server.listen(endpoint);
					await once(server, "listening", { signal: originalPermit });
					originalSocket = lstatSync(endpoint);
					server.on("error", close);
					if (!live() || gate === undefined || !originalProcesses())
						throw unavailable();
					if (writeSync(gate, Buffer.from([0x53])) !== 1) throw unavailable();
					watcher = setInterval(() => {
						try {
							if (live() && alive(harness) && protectedProcess(harnessPid)) {
								// A released socket whose write side finished can still carry
								// the relay's final bytes after its process exits.
								if (
									(gate === undefined &&
										admitted?.writableFinished &&
										!admitted.errored) ||
									originalProcesses()
								)
									return;
							}
						} catch {
							// An unreadable or exited process ends the permit.
						}
						close();
					}, 25);
					watcher.unref();
				} catch {
					close();
					throw unavailable();
				}
			},
		};
	} catch {
		close();
		throw unavailable();
	}
}
