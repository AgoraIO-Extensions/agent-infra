import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { isPaseoP3StdioDeclaration, paseoP3StdioDeclaration, preparePaseoP3StdioLaunch } from "./stdio/p3-launch.mjs";

const endpoint = "/run/paseo-stdio/p3.sock";
const sourceRevision = process.env.PASEO_P3_TEST_REVISION;
const unavailable = /RUNTIME_PASEO_P3_STDIO_UNAVAILABLE/;

function startRelay(root, extraArgs = []) {
	const { command, args } = paseoP3StdioDeclaration()["agent-infra-connection"];
	const child = spawn(command, [...args, ...extraArgs], {
		cwd: root,
		env: { ANTHROPIC_AUTH_TOKEN: "synthetic", HTTPS_PROXY: "synthetic", DIAGNOSTIC_MARKER: "synthetic" },
		stdio: ["pipe", "pipe", "ignore"],
	});
	child.stdin.on("error", () => {});
	return { child, exited: once(child, "close") };
}

test("p3 admits one original permit and retires old streams before a new listener", { timeout: 20_000 }, async () => {
	assert.ok(isPaseoP3StdioDeclaration(paseoP3StdioDeclaration()));
	const changed = paseoP3StdioDeclaration();
	changed["agent-infra-connection"].args.push("extra");
	assert.equal(isPaseoP3StdioDeclaration(changed), false);
	assert.equal(isPaseoP3StdioDeclaration({ ...paseoP3StdioDeclaration(), extra: changed }), false);

	const root = await mkdtemp("/tmp/paseo-p3-lease-");
	const controls = createServer({ allowHalfOpen: true });
	const path = join(root, "control.sock");
	const sockets = [];
	const children = [];
	const launches = [];
	const bound = (control, permit, onPeer = () => {}) => ({
		originalPermit: permit.signal, originalControl: control,
		sourceRevision, assertProtectedLayout: () => true, onPeer,
	});
	async function pair() {
		const accepted = once(controls, "connection");
		const remote = createConnection(path);
		const [local] = await accepted;
		sockets.push(remote, local);
		return [remote, local];
	}
	async function start(options) {
		const launch = await preparePaseoP3StdioLaunch(options);
		launches.push(launch);
		return launch;
	}
	try {
		controls.listen(path);
		await once(controls, "listening");
		const [remote, control] = await pair();
		const permit = new AbortController();
		const stale = new AbortController();
		stale.abort();
		await assert.rejects(start(bound(control, stale)), unavailable);
		await assert.rejects(start({ ...bound(control, new AbortController()), sourceRevision: "1".repeat(40) }), /INSTALLATION_INVALID/);
		const absent = startRelay(root);
		children.push(absent);
		absent.child.stdin.end();
		assert.deepEqual(await absent.exited, [1, null]);

		const first = Promise.withResolvers();
		const current = bound(control, permit, (peer) => first.resolve(peer));
		const launch = await start(current);
		await assert.rejects(start(current), unavailable);
		const [, otherControl] = await pair();
		const blocked = () => assert.fail("cross-session request was admitted");
		await assert.rejects(start({ ...bound(otherControl, new AbortController(), blocked), assertProtectedLayout: () => false }), unavailable);
		await assert.rejects(start(bound(otherControl, new AbortController(), blocked)), unavailable);

		const invalid = startRelay(root, ["extra"]);
		children.push(invalid);
		invalid.child.stdin.end();
		assert.deepEqual(await invalid.exited, [1, null]);

		const relay = startRelay(root);
		children.push(relay);
		const { instance, stream } = await first.promise;
		const nativeRead = once(stream, "data");
		relay.child.stdin.write(Buffer.from([0xa1, 0]));
		assert.deepEqual((await nativeRead)[0], Buffer.from([0xa1, 0]));
		const hostRead = once(relay.child.stdout, "data");
		stream.write(Buffer.from([0xfe, 0xb2]));
		assert.deepEqual((await hostRead)[0], Buffer.from([0xfe, 0xb2]));

		const duplicate = createConnection(endpoint);
		sockets.push(duplicate);
		duplicate.on("error", () => {});
		const duplicateClosed = new Promise((resolve) => duplicate.once("close", resolve));
		duplicate.resume();
		await duplicateClosed;

		relay.child.stdout.resume();
		permit.abort();
		await launch.closed;
		assert.equal(stream.destroyed, true);
		assert.equal(stream.read(), null);
		relay.child.stdin.end();
		await relay.exited;
		await assert.rejects(start(current), unavailable);

		const second = Promise.withResolvers();
		const next = await start(bound(control, new AbortController(), (peer) => second.resolve(peer)));
		const replacement = createConnection(endpoint);
		sockets.push(replacement);
		replacement.on("error", () => {});
		const observed = await second.promise;
		assert.notEqual(observed.instance, instance);
		const newBytes = once(observed.stream, "data");
		replacement.write(Buffer.from([3]));
		assert.deepEqual((await newBytes)[0], Buffer.from([3]));
		assert.equal(stream.read(), null);

		remote.end();
		await next.closed;
		assert.equal(observed.stream.destroyed, true);
		const refused = createConnection(endpoint);
		sockets.push(refused);
		await assert.rejects(once(refused, "connect"), { code: "ENOENT" });
	} finally {
		for (const launch of launches) launch.close();
		for (const socket of sockets) socket.destroy();
		for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
		await Promise.all([...launches.map(({ closed }) => closed), ...children.map(({ exited }) => exited)]);
		await new Promise((resolve) => controls.close(resolve));
		await rm(root, { recursive: true, force: true });
	}
});
