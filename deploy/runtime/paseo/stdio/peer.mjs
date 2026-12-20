import { once } from "node:events";
import { closeSync, lstatSync, readFileSync, readlinkSync, statfsSync, statSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, Socket } from "node:net";
import { protectPaseoStdioProcess } from "./protection.mjs";
import { verifyPaseoStdioRelay } from "./verify.mjs";

const require = createRequire("/app/package.json");
const mount = "/run/paseo-stdio";
const endpoint = `${mount}/mcp.sock`;
const TMPFS_MAGIC = 0x01021994;
const node = "/usr/local/bin/node";
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const POLLIN = 1;
const controlEndEvents = ["end", "close", "error"];

function unavailable() {
	return new Error("RUNTIME_PASEO_STDIO_PEER_UNAVAILABLE");
}

function processId(fd) {
	const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
	return Number(/^Pid:\s+(\d+)$/m.exec(info)?.[1]);
}

function parentId(pid) {
	const status = readFileSync(`/proc/${pid}/status`, "utf8");
	return Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]);
}

function pipeAt(pid, fd, access) {
	const path = `/proc/${pid}/fd/${fd}`;
	const descriptor = statSync(path, { bigint: true });
	const flags = readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8");
	const mode = /^flags:\s+([0-7]+)$/m.exec(flags)?.[1];
	if (!descriptor.isFIFO() || !readlinkSync(path).startsWith("pipe:[") ||
		mode === undefined || (Number.parseInt(mode, 8) & 3) !== access) {
		throw unavailable();
	}
	return descriptor;
}

function sameObject(left, right) {
	return left.dev === right.dev && left.ino === right.ino;
}

function protectedProcess(pid) {
	const fdDirectory = statSync(`/proc/${pid}/fd`);
	return fdDirectory.uid === 0 && (fdDirectory.mode & 0o077) === 0;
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
}) {
	const handles = [harness, relay, startGate];
	if (
		handles.some((fd) => !Number.isInteger(fd) || fd < 3) ||
		new Set(handles).size !== handles.length
	) {
		throw unavailable();
	}

	let libc;
	let server;
	let admitted;
	let originalSocket;
	let watcher;
	let closed = false;
	let activating = false;
	let gate = startGate;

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
			!directory.isDirectory() || directory.uid !== 1000 ||
			(directory.mode & 0o777) !== 0o700 || statfsSync(mount).type !== TMPFS_MAGIC ||
			!mounts.some((line) => line.split(" ")[4] === mount) ||
			(await assertProtectedLayout()) !== true
		) throw unavailable();
	}

	function controlLive() {
		return originalControl instanceof Socket && !originalControl.destroyed &&
			!originalControl.readableEnded && !originalControl.writableEnded;
	}

	function close() {
		if (closed) return;
		closed = true;
		if (originalPermit instanceof AbortSignal) originalPermit.removeEventListener("abort", close);
		if (originalControl instanceof Socket) {
			for (const event of controlEndEvents) originalControl.removeListener(event, close);
		}
		clearInterval(watcher);
		admitted?.destroy();
		server?.close();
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
		if (!(originalPermit instanceof AbortSignal) || typeof assertProtectedLayout !== "function" ||
			typeof onPeer !== "function" || !controlLive() || !protectedProcess("self")) throw unavailable();
		protectPaseoStdioProcess();
		originalPermit.throwIfAborted();
		await verifyLayout();
		const relayProgram = await verifyPaseoStdioRelay(sourceRevision);
		originalPermit.throwIfAborted();
		libc = require("koffi").load("libc.so.6");
		const getsockopt = libc.func("int getsockopt(int fd, int level, int name, void *value, void *size)");
		const poll = libc.func("int poll(void *fds, unsigned long count, int timeout)");
		const harnessPid = processId(harness);
		const relayPid = processId(relay);

		function alive(fd) {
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
			readlinkSync(`/proc/${relayPid}/exe`) !== node ||
			readlinkSync(`/proc/${relayPid}/cwd`) !== "/" ||
			readFileSync(`/proc/${relayPid}/cmdline`, "utf8") !==
				[node, "--disable-sigusr1", relayProgram, ""].join("\0") ||
			readFileSync(`/proc/${relayPid}/environ`).length !== 0 ||
			!sameObject(pipeAt(harnessPid, harnessInputWriter, 1), pipeAt(relayPid, 0, 0)) ||
			!sameObject(pipeAt(harnessPid, harnessOutputReader, 0), pipeAt(relayPid, 1, 1)) ||
			!sameObject(pipeAt("self", gate, 1), pipeAt(relayPid, 3, 0)) ||
			!originalProcesses()
		) throw unavailable();

		function trustedPeer(socket) {
			// The pinned Node runtime has no public descriptor accessor for a
			// Unix peer. Missing handles fail closed.
			const fd = socket._handle?.fd;
			if (!Number.isInteger(fd) || fd < 0) return false;
			const peer = Buffer.alloc(12);
			const size = Buffer.alloc(4);
			size.writeUInt32LE(peer.length);
			const current = lstatSync(endpoint);
			// This fresh listener did not exist before the expected relay was
			// pinned. A different process could not have held its live PID.
			return current.isSocket() &&
				sameObject(current, originalSocket) &&
				getsockopt(fd, SOL_SOCKET, SO_PEERCRED, peer, size) === 0 &&
				size.readUInt32LE() === peer.length &&
				peer.readInt32LE(0) === relayPid &&
				peer.readUInt32LE(4) === 1000 &&
				peer.readUInt32LE(8) === 1000 &&
				controlLive() && originalProcesses() &&
				protectedProcess(harnessPid) && protectedProcess(relayPid);
		}

		originalPermit.addEventListener("abort", close, { once: true });
		for (const event of controlEndEvents) originalControl.once(event, close);
		if (!controlLive()) throw unavailable();
		return {
			close,
			async activate() {
				if (closed || activating) throw unavailable();
				activating = true;
				try {
					await verifyLayout();
					if (closed || !controlLive() || originalPermit.aborted ||
						!originalProcesses() || !protectedProcess(harnessPid)) throw unavailable();
					server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, async (socket) => {
						socket.on("error", () => socket.destroy());
						try {
							if (closed || admitted || !trustedPeer(socket)) {
								socket.destroy();
								return;
							}
							admitted = socket;
							socket.once("close", close);
							await onPeer(socket);
							if (closed || socket.destroyed || !trustedPeer(socket)) throw unavailable();
							if (writeSync(gate, Buffer.from([0x52])) !== 1) throw unavailable();
							closeGate();
						} catch {
							socket.destroy();
							close();
						}
					});
					server.maxConnections = 8;
					server.listen(endpoint);
					await once(server, "listening", { signal: originalPermit });
					originalSocket = lstatSync(endpoint);
					server.on("error", close);
					if (closed || !originalProcesses()) throw unavailable();
					if (writeSync(gate, Buffer.from([0x53])) !== 1) throw unavailable();
					watcher = setInterval(() => {
						try {
							if (originalProcesses() && protectedProcess(harnessPid)) return;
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
