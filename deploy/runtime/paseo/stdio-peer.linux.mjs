import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync } from "node:fs";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection, createServer, Socket } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { preparePaseoStdioPeer } from "/opt/paseo/stdio/peer.mjs";
import { protectPaseoStdioProcess } from "/opt/paseo/stdio/protection.mjs";

const require = createRequire("/app/package.json");
const { sourceRevision } = JSON.parse(await readFile("/opt/paseo/stdio/build.json"));
const endpoint = "/run/paseo-stdio/mcp.sock";
const relayProgram = "/opt/paseo/stdio/relay.mjs";
const libc = require("koffi").load("libc.so.6");
const pidfdOpen = libc.func("int pidfd_open(int pid, unsigned int flags)");
const pipe2 = libc.func("int pipe2(void *fds, int flags)");

function nativePipe() {
	const descriptors = Buffer.alloc(8);
	assert.equal(pipe2(descriptors, 0o2000000), 0); // O_CLOEXEC
	return [descriptors.readInt32LE(), descriptors.readInt32LE(4)];
}

const harnessProgram = `
	const { spawn } = require("node:child_process");
	const { closeSync, createReadStream, writeSync } = require("node:fs");
	const [relayProgram, variant] = process.argv.slice(1);
	const relayPath = variant === "wrong-program" ? "-e" : relayProgram;
	const options = variant === "wrong-program" ? ["process.stdin.resume()"] : [];
	const spawnEnv = variant === "wrong-environment" ? { SYNTHETIC: "yes" } : {};
	const usesSocketpair = variant === "socketpair" || variant === "wrong-socketpair";
	const relay = spawn(process.execPath, ["--disable-sigusr1", relayPath, ...options], {
		cwd: "/", env: spawnEnv,
		stdio: [usesSocketpair ? "pipe" : 3, usesSocketpair ? "pipe" : 6, "ignore", 7],
	});
	relay.once("spawn", () => {
		for (const fd of [3, 6, 7, 8]) closeSync(fd);
		process.send({
			pid: relay.pid,
			writer: usesSocketpair ? relay.stdin._handle.fd : 4,
			reader: usesSocketpair ? relay.stdout._handle.fd : 5,
		});
	});
	process.on("message", async (message) => {
		if (message === "protect") {
			const { protectPaseoStdioProcess } = await import("/opt/paseo/stdio/protection.mjs");
			protectPaseoStdioProcess();
			process.send("protected");
		} else if (message === "bytes") {
			const data = usesSocketpair ? relay.stdout : createReadStream(null, { fd: 5 });
			data.once("data", (chunk) => process.send([...chunk]));
			if (usesSocketpair) relay.stdin.write(Buffer.from([0xcd, 0, 0xff]));
			else writeSync(4, Buffer.from([0xcd, 0, 0xff]));
		} else if (message === "send-after-stdout-eof") {
			const data = usesSocketpair ? relay.stdout : createReadStream(null, { fd: 5 });
			data.once("end", () => {
				const payload = Buffer.from([0x80, 0x00, 0x02]);
				if (usesSocketpair) relay.stdin.end(payload);
				else {
					writeSync(4, payload);
					closeSync(4);
				}
			});
			data.resume();
			process.send("awaiting-stdout-eof");
		} else if (message === "buffer-stdio") {
			writeSync(4, Buffer.from([0xcd, 0, 0xff]));
			process.send("buffered");
		} else if (message === "tool") {
			const probe = [
				'const { readlinkSync } = require("node:fs");',
				'const { createConnection } = require("node:net");',
				'for (const path of process.argv.slice(1)) {',
				'  try { readlinkSync(path); process.exit(2); } catch (error) {',
				'    if (error.code !== "EACCES" && error.code !== "EPERM") process.exit(3);',
				'  }',
				'}',
				'const candidate = createConnection("/run/paseo-stdio/mcp.sock");',
				'candidate.on("error", () => {});',
				'candidate.on("connect", () => candidate.write("synthetic-extra"));',
				'candidate.on("data", () => process.exit(4));',
			].join(" ");
			const hidden = ["/proc/" + process.pid + "/fd/4", "/proc/" + relay.pid + "/fd/0", "/proc/" + process.ppid + "/fd/1"];
			const tool = spawn(process.execPath, ["--disable-sigusr1", "-e", probe, "--", ...hidden], {
				cwd: "/", env: {}, stdio: "ignore",
			});
			tool.once("close", (code) => process.send(["tool-closed", code]));
		}
	});
	relay.once("close", () => process.send("relay-closed"));
`;

async function fixture(t, variant = "valid") {
	const [readFromHarness, writeToRelay] = nativePipe();
	const [readFromRelay, writeToHarness] = nativePipe();
	const [startRead, startWrite] = nativePipe();
	const [unrelatedRead, unrelatedWrite] = nativePipe();
	const native = spawn(process.execPath, ["--disable-sigusr1", "-e", harnessProgram, "--", relayProgram, variant], {
		env: {},
		stdio: ["ignore", "ignore", "inherit", readFromHarness, writeToRelay, readFromRelay, writeToHarness, startRead, unrelatedRead, "ipc"],
	});
	const exited = once(native, "close");
	const launch = once(native, "message");
	for (const fd of [readFromHarness, writeToRelay, readFromRelay, writeToHarness, startRead, unrelatedRead, unrelatedWrite]) {
		closeSync(fd);
	}
	const permit = new AbortController();
	const controlServer = createServer({ allowHalfOpen: true });
	const accepted = once(controlServer, "connection");
	const controlPath = "/run/paseo-stdio/original-control.sock";
	controlServer.listen(controlPath);
	await once(controlServer, "listening");
	const hostControl = createConnection({ path: controlPath, allowHalfOpen: true });
	const [originalControl] = await accepted;
	originalControl.on("error", () => {});
	hostControl.on("error", () => {});
	let transferred = false;
	t.after(async () => {
		permit.abort();
		native.kill();
		await exited;
		if (!transferred) closeSync(startWrite);
		hostControl.destroy();
		originalControl.destroy();
		await new Promise((resolve) => controlServer.close(resolve));
	});
	const [{ pid: relayPid, writer, reader }] = await Promise.race([
		launch,
		exited.then(([code]) => assert.fail(`Harness exited before reporting its child (${code})`)),
	]);
	return {
		native,
		relayPid,
		hostControl,
		originalControl,
		permit,
		async prepare(onPeer, extra = {}, prepare = preparePaseoStdioPeer) {
			const harness = pidfdOpen(native.pid, 0);
			const relay = pidfdOpen(relayPid, 0);
			assert.ok(harness >= 3 && relay >= 3);
			transferred = true;
			return prepare({
				harness, relay,
				harnessInputWriter: variant === "wrong-pipe" || variant === "wrong-socketpair" ? reader : writer,
				harnessOutputReader: reader,
				startGate: startWrite,
				originalPermit: permit.signal,
				originalControl,
				sourceRevision,
				onPeer,
				assertProtectedLayout: async () => {
					assert.equal((await stat("/run/paseo-stdio")).mode & 0o777, 0o700);
					assert.match(await readFile("/proc/self/status", "utf8"), /^CapEff:\s+0+$/m);
					return true;
				},
				...extra,
			});
		},
		async protect() {
			const protectedMessage = once(native, "message");
			native.send("protect");
			assert.equal((await protectedMessage)[0], "protected");
		},
	};
}

async function deniedPeer() {
	const client = createConnection(endpoint);
	client.on("error", () => {});
	const closed = new Promise((resolve) => client.once("close", resolve));
	client.once("connect", () => client.write(Buffer.from([8, 9])));
	await closed;
}

protectPaseoStdioProcess();

test("only the fixed relay on the original Harness pipes can advance the permit", { timeout: 10000 }, async (t) => {
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	const f = await fixture(t);
	const channel = await f.prepare(resolvePeer);
	assert.equal(await readlink(`/proc/${f.relayPid}/fd/0`), await readlink(`/proc/${f.native.pid}/fd/4`));
	assert.equal(await readlink(`/proc/${f.relayPid}/fd/1`), await readlink(`/proc/${f.native.pid}/fd/5`));
	const harnessControl = await readlink(`/proc/${f.native.pid}/fd/9`);
	const relayFdRoot = `/proc/${f.relayPid}/fd`;
	for (const fd of await readdir(relayFdRoot)) {
		const target = await readlink(`${relayFdRoot}/${fd}`).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		assert.notEqual(target, harnessControl);
	}
	await deniedPeer(); // No socket is open before protection and activation.
	await f.protect();
	process.kill(f.relayPid, "SIGSTOP");
	try {
		await channel.activate();
		await deniedPeer();
	} finally {
		process.kill(f.relayPid, "SIGCONT");
	}
	const peer = await attached;
	assert.equal((await stat(`/proc/${f.relayPid}/fd`)).uid, 0);
	assert.equal((await stat(`/proc/${f.native.pid}/fd`)).uid, 0);
	await deniedPeer();
	const toolClosed = once(f.native, "message");
	f.native.send("tool");
	assert.deepEqual((await toolClosed)[0], ["tool-closed", 0]);

	const hostBytes = once(peer, "data");
	peer.resume();
	const harnessBytes = once(f.native, "message");
	peer.write(Buffer.from([0xab, 0, 0xfe]));
	f.native.send("bytes");
	assert.deepEqual((await hostBytes)[0], Buffer.from([0xcd, 0, 0xff]));
	assert.deepEqual((await harnessBytes)[0], [0xab, 0, 0xfe]);
	const closed = once(peer, "close");
	const relayExited = once(f.native, "message");
	f.permit.abort();
	await closed;
	assert.equal((await relayExited)[0], "relay-closed");
	assert.equal(f.native.exitCode, null);
	await deniedPeer();
});

test("the companion can bind the fixed declaration to a single original launch", { timeout: 10000 }, async (t) => {
	const { paseoStdioDeclaration, preparePaseoStdioLaunch } = await import("/opt/paseo/stdio/launch.mjs");
	assert.deepEqual(paseoStdioDeclaration(), {
		"agent-infra-connection": {
			type: "stdio",
			command: "/usr/local/bin/node",
			args: ["--disable-sigusr1", "/opt/paseo/stdio/relay.mjs"],
			env: {},
		},
	});
	const f = await fixture(t, "socketpair");
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	let takeLaunch;
	const channel = await f.prepare(resolvePeer, {}, ({
		harness, relay, harnessInputWriter, harnessOutputReader, startGate, ...permit
	}) => {
		takeLaunch = () => ({ harness, relay, harnessInputWriter, harnessOutputReader, startGate });
		return preparePaseoStdioLaunch({ ...permit, takeNativeLaunch: takeLaunch });
	});
	await f.protect();
	await channel.activate();
	const { instance, stream } = await attached;
	assert.ok(instance);
	const data = once(stream, "data");
	f.native.send("bytes");
	assert.deepEqual((await data)[0], Buffer.from([0xcd, 0, 0xff]));
	let duplicateLaunch = 0;
	await assert.rejects(preparePaseoStdioLaunch({
		originalPermit: f.permit.signal,
		originalControl: f.originalControl,
		sourceRevision,
		assertProtectedLayout: () => true,
		onPeer: () => assert.fail("duplicate launch admitted"),
		takeNativeLaunch: () => {
			duplicateLaunch++;
			return takeLaunch();
		},
	}), /STDIO_LAUNCH_UNAVAILABLE/);
	assert.equal(duplicateLaunch, 0);
	const closed = once(stream, "close");
	channel.close();
	await closed;
	await deniedPeer();
});

test("the companion does not take launch handles without the original live control", async () => {
	const { preparePaseoStdioLaunch } = await import("/opt/paseo/stdio/launch.mjs");
	const control = new Socket();
	try {
		await assert.rejects(preparePaseoStdioLaunch({
			originalPermit: new AbortController().signal,
			originalControl: control,
			sourceRevision,
			assertProtectedLayout: () => true,
			takeNativeLaunch: () => assert.fail("invalid control took launch handles"),
			onPeer: () => assert.fail("invalid control admitted"),
		}), /STDIO_LAUNCH_UNAVAILABLE/);
	} finally {
		control.destroy();
	}
});

for (const variant of ["wrong-program", "wrong-environment", "wrong-pipe", "wrong-socketpair"]) {
	test(`rejects ${variant} before opening the listener`, { timeout: 10000 }, async (t) => {
		const f = await fixture(t, variant);
		await assert.rejects(f.prepare(() => assert.fail("invalid launch admitted")), /STDIO_PEER_UNAVAILABLE/);
		await deniedPeer();
	});
}

test("a live but unprotected Harness cannot activate", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	const channel = await f.prepare(() => assert.fail("unprotected Harness admitted"));
	await assert.rejects(channel.activate(), /STDIO_PEER_UNAVAILABLE/);
	await deniedPeer();
});

test("a revoked original permit cannot activate", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	const channel = await f.prepare(() => assert.fail("expired permit admitted"));
	await f.protect();
	f.permit.abort();
	await assert.rejects(channel.activate(), /STDIO_PEER_UNAVAILABLE/);
	await deniedPeer();
});

test("isolation lost before activation refuses the launch", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	let isolated = true;
	const channel = await f.prepare(() => assert.fail("unisolated launch admitted"), {
		assertProtectedLayout: () => isolated,
	});
	await f.protect();
	isolated = false;
	await assert.rejects(channel.activate(), /STDIO_PEER_UNAVAILABLE/);
	await deniedPeer();
});

test("an exited original Harness cannot activate", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	const channel = await f.prepare(() => assert.fail("expired Harness admitted"));
	const exit = once(f.native, "close");
	f.native.kill();
	await exit;
	await assert.rejects(channel.activate(), /STDIO_PEER_UNAVAILABLE/);
	await deniedPeer();
});

test("a prior endpoint is never allowed to release the original pipes", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	const channel = await f.prepare(() => assert.fail("replacement socket admitted"));
	await f.protect();
	let connections = 0;
	const foreign = createServer((socket) => {
		connections++;
		socket.destroy();
	});
	foreign.listen(endpoint);
	await once(foreign, "listening");
	try {
		await assert.rejects(channel.activate(), /STDIO_PEER_UNAVAILABLE/);
		assert.equal(connections, 0);
	} finally {
		await new Promise((resolve) => foreign.close(resolve));
	}
});

test("the original Host control connection directly revokes the local stream", { timeout: 10000 }, async (t) => {
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	const f = await fixture(t);
	const channel = await f.prepare(resolvePeer);
	await f.protect();
	await channel.activate();
	const peer = await attached;
	await assert.rejects(channel.activate(), /STDIO_PEER_UNAVAILABLE/);
	const closed = once(peer, "close");
	f.hostControl.end();
	await closed;
	assert.equal(f.permit.signal.aborted, false);
	await deniedPeer();
});

test("revocation during channel binding releases no relay bytes", { timeout: 10000 }, async (t) => {
	let resolveBound;
	const afterBind = new Promise((resolve) => { resolveBound = resolve; });
	const f = await fixture(t);
	const channel = await f.prepare(async (peer) => {
		const discarded = new Promise((resolve) => peer.once("close", resolve));
		peer.on("data", () => assert.fail("revoked relay wrote bytes"));
		peer.resume();
		f.permit.abort();
		await discarded;
		resolveBound();
	});
	await f.protect();
	await channel.activate();
	await afterBind;
	await deniedPeer();
});

test("an unconnected Host control socket cannot start a relay", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	const unused = new Socket();
	t.after(() => unused.destroy());
	await assert.rejects(f.prepare(() => assert.fail("unconnected Host admitted"), {
		originalControl: unused,
	}), /STDIO_PEER_UNAVAILABLE/);
	await deniedPeer();
});

test("the local Host control write end revokes a half-open channel", { timeout: 10000 }, async (t) => {
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	const f = await fixture(t);
	const channel = await f.prepare(resolvePeer);
	await f.protect();
	await channel.activate();
	const peer = await attached;
	const unexpected = [];
	peer.on("data", (chunk) => unexpected.push(chunk));
	const closed = once(peer, "close");
	const relayExited = once(f.native, "message");
	const remoteEnd = once(f.hostControl.resume(), "end");
	f.originalControl.end();
	await remoteEnd;
	assert.equal(f.hostControl.writable, true);
	await closed;
	assert.equal((await relayExited)[0], "relay-closed");
	assert.deepEqual(unexpected, []);
	await deniedPeer();
});

test("isolation lost during Host binding releases no buffered stdio", { timeout: 10000 }, async (t) => {
	const f = await fixture(t);
	const buffered = once(f.native, "message");
	f.native.send("buffer-stdio");
	assert.equal((await buffered)[0], "buffered");
	let isolated = true;
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	const channel = await f.prepare((peer) => {
		isolated = false;
		resolvePeer(peer);
	}, { assertProtectedLayout: async () => isolated });
	await f.protect();
	await channel.activate();
	const peer = await attached;
	const chunks = [];
	peer.on("data", (chunk) => chunks.push(chunk));
	await once(peer, "close");
	assert.deepEqual(chunks, []);
	await deniedPeer();
});

test("Linux proves the two Unix socketpairs from Node native stdio", { timeout: 10000 }, async (t) => {
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	const f = await fixture(t, "socketpair");
	const channel = await f.prepare(resolvePeer);
	assert.match(await readlink(`/proc/${f.relayPid}/fd/0`), /^socket:/);
	assert.match(await readlink(`/proc/${f.relayPid}/fd/1`), /^socket:/);
	await f.protect();
	await channel.activate();
	const peer = await attached;
	const hostBytes = once(peer, "data");
	const harnessBytes = once(f.native, "message");
	peer.resume();
	peer.write(Buffer.from([0xab, 0, 0xfe]));
	f.native.send("bytes");
	assert.deepEqual((await hostBytes)[0], Buffer.from([0xcd, 0, 0xff]));
	assert.deepEqual((await harnessBytes)[0], [0xab, 0, 0xfe]);
	f.permit.abort();
});

for (const revoked of [false, true]) {
	const title = revoked
		? "revocation drops buffered output even after the relay exits"
		: "the guarded stream preserves half-close on an admitted native socketpair";
	test(title, { timeout: 10000 }, async (t) => {
		let resolvePeer;
		const attached = new Promise((resolve) => { resolvePeer = resolve; });
		const f = await fixture(t, "socketpair");
		const channel = await f.prepare(resolvePeer);
		await f.protect();
		await channel.activate();
		const peer = await attached;
		const initial = once(peer, "data");
		const originalOutput = once(f.native, "message");
		peer.resume();
		peer.write(Buffer.from([0xb0]));
		f.native.send("bytes");
		assert.deepEqual((await initial)[0], Buffer.from([0xcd, 0, 0xff]));
		assert.deepEqual((await originalOutput)[0], [0xb0]);
		peer.pause();
		const awaitingEof = once(f.native, "message");
		f.native.send("send-after-stdout-eof");
		assert.equal((await awaitingEof)[0], "awaiting-stdout-eof");

		const output = Promise.all([once(f.native, "message"), once(peer, "readable")]);
		peer.end();
		const [relayExited] = await output;
		assert.equal(relayExited[0], "relay-closed");
		// Keep the Host reader paused across the relay's normal exit.
		await delay(100);
		assert.equal(peer.readableLength, 3);
		const chunks = [];
		if (revoked) {
			const closed = once(peer, "close");
			peer.on("data", (chunk) => chunks.push(chunk));
			f.permit.abort();
			assert.equal(peer.read(), null);
			peer.resume();
			await closed;
			assert.deepEqual(chunks, []);
			await deniedPeer();
		} else {
			for await (const chunk of peer) chunks.push(chunk);
			assert.deepEqual(Buffer.concat(chunks), Buffer.from([0x80, 0x00, 0x02]));
		}
	});
}
