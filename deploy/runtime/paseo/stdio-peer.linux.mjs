import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readlink, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import test from "node:test";
import { listenPaseoStdioPeer } from "/opt/paseo/stdio/peer.mjs";

const require = createRequire("/app/package.json");
const { sourceRevision } = JSON.parse(await readFile("/opt/paseo/stdio/build.json"));
const endpoint = "/run/paseo-stdio/mcp.sock";
const fixture = `
	const { spawn } = require("node:child_process");
	const { createConnection } = require("node:net");
	process.on("message", (path) => {
		if (path === "tool") {
			const tool = spawn(process.execPath, ["--disable-sigusr1", "/opt/paseo/stdio/relay.mjs"], {
				env: {},
				stdio: ["pipe", "pipe", "ignore"],
			});
			tool.stdin.on("error", () => {});
			tool.stdin.end(Buffer.from([15, 16]));
			tool.once("close", () => process.send("tool-closed"));
			return;
		}
		const socket = createConnection(path);
		socket.on("error", () => {});
		socket.on("data", () => {});
		socket.once("connect", () => socket.write(Buffer.from([0, 255, 128])));
		socket.once("close", () => process.send("closed"));
	});
`;

const relayExec = `
	const { createRequire } = require("node:module");
	const requireApp = createRequire("/app/package.json");
	const libc = requireApp("koffi").load("libc.so.6");
	const execve = libc.func("int execve(const char *path, const char **argv, const char **envp)");
	const fcntl = libc.func("int fcntl(int fd, int command, int flags)");
	process.once("message", () => {
		process.disconnect();
		for (const fd of [0, 1, 2]) {
			if (fcntl(fd, 2, 0) !== 0) process.exit(2);
		}
		const node = "/usr/local/bin/node";
		execve(node, [node, "--disable-sigusr1", "/opt/paseo/stdio/relay.mjs", null], [null]);
		process.exit(2);
	});
`;

async function runFixture(t, onPeer, launcher = fixture) {
	const permit = new AbortController();
	assert.equal(process.platform, "linux");
	assert.equal(process.getuid(), 1000);
	const status = await readFile("/proc/self/status", "utf8");
	assert.match(status, /^CapEff:\s+0+$/m);
	assert.match(status, /^NoNewPrivs:\s+1$/m);
	assert.match(status, /^Seccomp:\s+2$/m);
	const native = require("koffi").load("libc.so.6");
	const openPidFd = native.func("int pidfd_open(int pid, unsigned int flags)");
	const relay = spawn(process.execPath, ["--disable-sigusr1", "-e", launcher], {
		env: {},
		stdio: ["pipe", "pipe", "inherit", "ipc"],
	});
	relay.stdin.on("error", () => {});
	const exited = once(relay, "close");
	t.after(async () => {
		permit.abort();
		relay.kill();
		await exited;
		native.unload();
	});
	const handles = { harness: openPidFd(process.pid, 0), relay: openPidFd(relay.pid, 0) };
	assert.ok(handles.harness > 2 && handles.relay > 2);
	const ready = () => listenPaseoStdioPeer({
		...handles,
		originalPermit: permit.signal,
		sourceRevision,
		onPeer,
	});
	return { harness: handles.harness, relay, exited, ready, permit };
}

test("connects only the still-live child of the original Harness and revokes the connection", { timeout: 10000 }, async (t) => {
	let admitted;
	let seen = 0;
	let notifyAdmitted;
	const data = new Promise((resolve) => { notifyAdmitted = resolve; });
	const fixture = await runFixture(t, (socket) => {
		seen++;
		admitted = socket;
		socket.once("data", notifyAdmitted);
		socket.resume();
	});
	await fixture.ready();

	// Same effective identity as the trusted child, with different kernel provenance.
	const other = createConnection(endpoint);
	other.on("error", () => {});
	const otherClosed = new Promise((resolve) => other.once("close", resolve));
	other.once("connect", () => other.write(Buffer.from([3, 4])));
	await otherClosed;
	assert.equal(seen, 0);

	// The actual immutable relay with empty environment must also be rejected
	// unless the trusted launcher transferred its process handle.
	const repeated = spawn(process.execPath, ["--disable-sigusr1", "/opt/paseo/stdio/relay.mjs"], {
		env: {},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const repeatedExited = once(repeated, "close");
	repeated.stdin.on("error", () => {});
	repeated.stdin.end(Buffer.from([5, 6]));
	await repeatedExited;
	assert.equal(seen, 0);

	const toolClosed = once(fixture.relay, "message");
	fixture.relay.send("tool");
	assert.equal((await toolClosed)[0], "tool-closed");
	assert.equal(seen, 0);

	fixture.relay.send(endpoint);
	assert.deepEqual(await data, Buffer.from([0, 255, 128]));
	assert.equal(seen, 1);
	const duplicateClosed = once(fixture.relay, "message");
	fixture.relay.send(endpoint);
	assert.equal((await duplicateClosed)[0], "closed");
	assert.equal(seen, 1);

	const [closed] = await Promise.all([
		once(fixture.relay, "message"),
		new Promise((resolve) => {
			admitted.once("close", resolve);
			fixture.permit.abort();
		}),
	]);
	assert.equal(closed[0], "closed");
	await assert.rejects(readFile(`/proc/self/fdinfo/${fixture.harness}`), { code: "ENOENT" });
});

test("rejects an exited relay before opening its listener", { timeout: 10000 }, async (t) => {
	const fixture = await runFixture(t, () => assert.fail("expired process admitted"));
	fixture.relay.kill();
	await fixture.exited;
	await assert.rejects(fixture.ready(), /RUNTIME_PASEO_STDIO_PEER_UNAVAILABLE/);
});

test("rejects an already revoked original permit", { timeout: 10000 }, async (t) => {
	const fixture = await runFixture(t, () => assert.fail("expired permit admitted"));
	fixture.permit.abort();
	await assert.rejects(fixture.ready(), /RUNTIME_PASEO_STDIO_PEER_UNAVAILABLE/);
});

test("rejects the original relay if the socket pathname was replaced", { timeout: 10000 }, async (t) => {
	const fixture = await runFixture(t, () => assert.fail("moved endpoint admitted"));
	await fixture.ready();
	const moved = endpoint + ".original";
	await rename(endpoint, moved);
	t.after(() => rm(moved, { force: true }));
	const closed = once(fixture.relay, "message");
	fixture.relay.send(moved);
	assert.equal((await closed)[0], "closed");
});

test("the trusted launcher can exec the immutable relay on its original pipes", { timeout: 10000 }, async (t) => {
	let resolvePeer;
	const attached = new Promise((resolve) => { resolvePeer = resolve; });
	const fixture = await runFixture(t, resolvePeer, relayExec);
	await fixture.ready();
	const path = `/proc/${fixture.relay.pid}/fd`;
	const stdin = await readlink(`${path}/0`);
	const stdout = await readlink(`${path}/1`);
	const launcherControl = await readlink(`${path}/3`);
	fixture.relay.send("start");
	const peer = await Promise.race([
		attached,
		fixture.exited.then(([code]) => assert.fail(`relay did not bind (exit ${code})`)),
	]);

	assert.equal(await readlink(`${path}/0`), stdin);
	assert.equal(await readlink(`${path}/1`), stdout);
	const childControl = await readlink(`${path}/3`).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	assert.notEqual(childControl, launcherControl);

	const hostBytes = once(peer, "data");
	const nativeBytes = once(fixture.relay.stdout, "data");
	peer.resume();
	peer.write(Buffer.from([0xab, 0, 0xfe]));
	fixture.relay.stdin.write(Buffer.from([0xcd, 0, 0xff]));
	assert.deepEqual((await hostBytes)[0], Buffer.from([0xcd, 0, 0xff]));
	assert.deepEqual((await nativeBytes)[0], Buffer.from([0xab, 0, 0xfe]));
	fixture.permit.abort();
	fixture.relay.stdin.end();
	await fixture.exited;
});
