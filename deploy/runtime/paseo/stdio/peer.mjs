import { once } from "node:events";
import { closeSync, lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { verifyPaseoStdioRelay } from "./verify.mjs";

const require = createRequire("/app/package.json");
const endpoint = "/run/paseo-stdio/mcp.sock";
const SOL_SOCKET = 1;
const SO_PEERCRED = 17;
const POLLIN = 1;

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

/**
 * The caller transfers the pidfds from a trusted launcher and holds the relay
 * before connect until this function returns. The permit's abort signal must
 * cover revocation, original Host channel closure and original Harness exit.
 * The caller retains the protected Harness pipes and checks mount isolation.
 */
export async function listenPaseoStdioPeer({
	harness,
	relay,
	originalPermit,
	sourceRevision,
	onPeer,
}) {
	if (
		process.platform !== "linux" ||
		!["arm64", "x64"].includes(process.arch) ||
		process.getuid() !== 1000 ||
		!Number.isInteger(harness) ||
		!Number.isInteger(relay) ||
		harness < 3 ||
		relay < 3 ||
		harness === relay
	) {
		throw unavailable();
	}

	let libc;
	let server;
	let admitted;
	let originalSocket;
	let closed = false;

	function close() {
		if (closed) return;
		closed = true;
		originalPermit.removeEventListener("abort", close);
		admitted?.destroy();
		server?.close();
		closeSync(relay);
		closeSync(harness);
		libc?.unload();
	}

	try {
		await verifyPaseoStdioRelay(sourceRevision);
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

		if (
			!(harnessPid > 1 && relayPid > 1) ||
			parentId(relayPid) !== harnessPid ||
			!alive(harness) ||
			!alive(relay)
		) {
			throw unavailable();
		}

		function trustedPeer(socket) {
			// The pinned Node runtime has no public descriptor accessor for a
			// Unix peer. Missing handles fail closed.
			const fd = socket._handle?.fd;
			if (!Number.isInteger(fd) || fd < 0) return false;
			const peer = Buffer.alloc(12);
			const size = Buffer.alloc(4);
			size.writeUInt32LE(peer.length);
			const current = lstatSync(endpoint);
			// The listener was created after pinning the expected relay and is
			// fresh for this permit. A different process could not have held the
			// expected PID while connecting to this listener if the pidfd is live.
			return current.isSocket() &&
				current.dev === originalSocket.dev && current.ino === originalSocket.ino &&
				getsockopt(fd, SOL_SOCKET, SO_PEERCRED, peer, size) === 0 &&
				size.readUInt32LE() === peer.length &&
				peer.readInt32LE(0) === relayPid &&
				peer.readUInt32LE(4) === 1000 &&
				peer.readUInt32LE(8) === 1000 &&
				parentId(relayPid) === harnessPid &&
				alive(relay) &&
				alive(harness);
		}

		server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
			socket.on("error", () => socket.destroy());
			try {
				if (closed || admitted || !trustedPeer(socket)) {
					socket.destroy();
					return;
				}
				admitted = socket;
				socket.once("close", close);
				onPeer(socket);
			} catch {
				socket.destroy();
				close();
			}
		});
		server.maxConnections = 8;
		originalPermit.addEventListener("abort", close, { once: true });
		server.listen(endpoint);
		await once(server, "listening", { signal: originalPermit });
		originalSocket = lstatSync(endpoint);
		server.on("error", close);
		return { close };
	} catch {
		close();
		throw unavailable();
	}
}
