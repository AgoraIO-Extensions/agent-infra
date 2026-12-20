import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { verifyPaseoStdioRelay } from "/opt/paseo/stdio/verify.mjs";

const relay = "/opt/paseo/stdio/relay.mjs";
const endpoint = "/run/paseo-stdio/mcp.sock";

test("the installed relay matches the image source and is read-only", async () => {
	const { sourceRevision } = JSON.parse(await readFile("/opt/paseo/stdio/build.json", "utf8"));
	assert.equal(await verifyPaseoStdioRelay(sourceRevision), relay);
	await assert.rejects(verifyPaseoStdioRelay("0".repeat(40)), /INSTALLATION_INVALID/);
	await assert.rejects(writeFile(relay, ""), { code: "EROFS" });
});

function startRelay(args = [], env = {}) {
	const child = spawn("/usr/local/bin/node", ["--disable-sigusr1", relay, ...args], {
		env,
		cwd: "/",
		stdio: ["pipe", "pipe", "pipe", "pipe"],
	});
	child.stdin.on("error", () => {});
	child.stdio[3].on("error", () => {});
	child.stdio[3].write("S");
	return { child, exited: once(child, "close") };
}

async function collect(stream, { allowConnectionReset = false } = {}) {
	const chunks = [];
	try {
		for await (const chunk of stream) chunks.push(chunk);
	} catch (error) {
		if (!allowConnectionReset || error.code !== "ECONNRESET") throw error;
	}
	return Buffer.concat(chunks);
}

test("relays raw bytes with independent EOF in both directions", { timeout: 10000 }, async () => {
	assert.equal(process.platform, "linux");
	assert.equal(process.getuid(), 1000);
	const server = createServer({ allowHalfOpen: true });
	const connected = once(server, "connection");
	server.listen(endpoint);
	await once(server, "listening");
	const { child, exited } = startRelay();
	let peer;
	try {
		[peer] = await Promise.race([
			connected,
			exited.then(([code]) => assert.fail(`relay exited before connecting with code ${code}`)),
		]);
		child.stdio[3].end("R");

		const actualOutput = collect(child.stdout);
		peer.write(Buffer.from([0x80, 0x00]));
		peer.end(Buffer.from([0xff, 0x0a]));
		assert.deepEqual(await actualOutput, Buffer.from([0x80, 0x00, 0xff, 0x0a]));
		assert.equal(child.exitCode, null);

		const actualInput = collect(peer);
		child.stdin.write(Buffer.from([0x0d, 0x0a]));
		child.stdin.end(Buffer.from([0x00, 0xfe]));
		assert.deepEqual(await actualInput, Buffer.from([0x0d, 0x0a, 0x00, 0xfe]));
		assert.deepEqual(await exited, [0, null]);
	} finally {
		peer?.destroy();
		child.kill();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("rejects arguments, environment and an absent listener", { timeout: 10000 }, async () => {
	const server = createServer((channel) => {
		connections++;
		channel.destroy();
	});
	let connections = 0;
	server.listen(endpoint);
	await once(server, "listening");
	try {
		const extraArgument = startRelay(["/tmp/another.sock"]);
		const otherEnvironment = startRelay([], { MCP_ENDPOINT: "/tmp/another.sock" });
		for (const { child, exited } of [extraArgument, otherEnvironment]) {
			child.stdin.end();
			assert.deepEqual(await exited, [1, null]);
			assert.equal((await collect(child.stdout)).length, 0);
			assert.equal((await collect(child.stderr)).length, 0);
		}
		assert.equal(connections, 0);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}

	const { child, exited } = startRelay();
	child.stdin.end();
	assert.deepEqual(await exited, [1, null]);
	assert.equal((await collect(child.stdout)).length, 0);
});

test("bounds buffering and drains when the peer resumes", { timeout: 10000 }, async () => {
	const server = createServer({ allowHalfOpen: true });
	const connected = once(server, "connection");
	server.listen(endpoint);
	await once(server, "listening");
	const { child, exited } = startRelay();
	let peer;
	try {
		[peer] = await Promise.race([
			connected,
			exited.then(([code]) => assert.fail(`relay exited before connecting with code ${code}`)),
		]);
		child.stdio[3].end("R");
		const payload = Buffer.alloc(2 * 1024 * 1024, 0xa5);
		const flushed = new Promise((resolve, reject) => {
			child.stdin.end(payload, (error) => error ? reject(error) : resolve());
		});
		assert.equal(await Promise.race([flushed.then(() => "flushed"), delay(50, "blocked")]), "blocked");
		const actualOutput = collect(child.stdout);
		const actualInput = collect(peer);
		peer.end(payload);
		assert.deepEqual(await actualInput, payload);
		assert.deepEqual(await actualOutput, payload);
		await flushed;
		assert.deepEqual(await exited, [0, null]);
	} finally {
		peer?.destroy();
		child.kill();
		await new Promise((resolve) => server.close(resolve));
	}
});

test("relay termination closes the local stream and leaves no live listener", { timeout: 10000 }, async () => {
	const server = createServer({ allowHalfOpen: true });
	const connected = once(server, "connection");
	server.listen(endpoint);
	await once(server, "listening");
	const { child, exited } = startRelay();
	let peer;
	try {
		[peer] = await Promise.race([
			connected,
			exited.then(([code]) => assert.fail(`relay exited before connecting with code ${code}`)),
		]);
		child.stdio[3].end("R");
		const drained = collect(peer);
		assert.equal(child.kill("SIGKILL"), true);
		assert.deepEqual(await exited, [null, "SIGKILL"]);
		assert.equal((await drained).length, 0);
	} finally {
		peer?.destroy();
		child.kill();
		await new Promise((resolve) => server.close(resolve));
	}
	const next = startRelay();
	next.child.stdin.end();
	assert.deepEqual(await next.exited, [1, null]);
});

test("kernel connect alone releases no bytes to a replacement listener", { timeout: 10000 }, async () => {
	const foreign = createServer({ allowHalfOpen: true });
	const connected = once(foreign, "connection");
	foreign.listen(endpoint);
	await once(foreign, "listening");
	const { child, exited } = startRelay();
	let peer;
	try {
		[peer] = await connected;
		// The relay can close the Unix socket with the replacement listener's
		// bytes unread. Whether it finishes with EOF or reset, neither side
		// may see bytes from the other's stream.
		const [status, hostOutput, relayOutput] = await Promise.all([
			exited,
			collect(peer, { allowConnectionReset: true }),
			collect(child.stdout),
			new Promise((resolve, reject) => {
				peer.write(Buffer.from([0xb1, 0xb2]), (error) => {
					if (error) {
						reject(error);
						return;
					}
					child.stdin.write(Buffer.from([0xa1, 0xa2]));
					child.stdio[3].end();
					resolve();
				});
			}),
		]);
		assert.deepEqual(status, [1, null]);
		assert.deepEqual(hostOutput, Buffer.alloc(0));
		assert.deepEqual(relayOutput, Buffer.alloc(0));
	} finally {
		peer?.destroy();
		child.kill();
		await new Promise((resolve) => foreign.close(resolve));
	}
});
