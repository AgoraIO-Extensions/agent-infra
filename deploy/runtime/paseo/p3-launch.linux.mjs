import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
		const admitted = Promise.withResolvers();
		const current = bound(control, permit, (peer) => {
			first.resolve(peer);
			return admitted.promise;
		});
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
		let nativeDelivered = false;
		let hostDelivered = false;
		const nativeRead = once(stream, "data").then((result) => {
			nativeDelivered = true;
			return result;
		});
		const hostRead = once(relay.child.stdout, "data").then((result) => {
			hostDelivered = true;
			return result;
		});
		relay.child.stdin.write(Buffer.from([0xa1, 0]));
		stream.write(Buffer.from([0xfe, 0xb2]));
		await delay(50);
		assert.equal(nativeDelivered, false);
		assert.equal(hostDelivered, false);
		admitted.resolve();
		assert.deepEqual((await nativeRead)[0], Buffer.from([0xa1, 0]));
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
		// Leave the native input open. Revoking the Host lease must stop the relay.
		assert.deepEqual(await relay.exited, [0, null]);
		await assert.rejects(start(current), unavailable);

		const second = Promise.withResolvers();
		const nextPermit = new AbortController();
		const nextOptions = bound(control, nextPermit, (peer) => second.resolve(peer));
		const next = await start(nextOptions);
		const replacement = startRelay(root);
		children.push(replacement);
		const observed = await second.promise;
		assert.notEqual(observed.instance, instance);
		const newBytes = once(observed.stream, "data");
		replacement.child.stdin.write(Buffer.from([3]));
		assert.deepEqual((await newBytes)[0], Buffer.from([3]));
		assert.equal(stream.read(), null);
		replacement.child.kill();
		assert.deepEqual(await replacement.exited, [null, "SIGTERM"]);
		await next.closed;
		assert.equal(control.readyState, "open");
		assert.equal(nextPermit.signal.aborted, false);
		assert.equal(observed.stream.destroyed, true);
		await assert.rejects(new Promise((resolve, reject) => observed.stream.write(Buffer.from([4]), (error) =>
			error ? reject(error) : resolve())), { code: "ERR_STREAM_DESTROYED" });
		await assert.rejects(start(nextOptions), unavailable);

		const third = Promise.withResolvers();
		const final = await start(bound(control, new AbortController(), (peer) => third.resolve(peer)));
		const last = startRelay(root);
		children.push(last);
		const lastPeer = await third.promise;
		assert.notEqual(lastPeer.instance, observed.instance);
		const lastBytes = once(lastPeer.stream, "data");
		last.child.stdin.write(Buffer.from([5]));
		assert.deepEqual((await lastBytes)[0], Buffer.from([5]));
		remote.end();
		await final.closed;
		assert.equal(lastPeer.stream.destroyed, true);
		assert.deepEqual(await last.exited, [0, null]);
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

for (const size of [0, 1, 2 * 1024 * 1024]) {
	test(`p3 retires an unread peer with ${size} native bytes`, { timeout: 10_000 }, async () => {
		const root = await mkdtemp("/tmp/paseo-p3-unread-");
		const controls = createServer({ allowHalfOpen: true });
		const controlPath = join(root, "control.sock");
		let remote, control, relay, launch, replacement, next;
		const closeBudget = new AbortController();
		try {
			controls.listen(controlPath);
			await once(controls, "listening");
			const accepted = once(controls, "connection");
			remote = createConnection(controlPath);
			[control] = await accepted;
			const admitted = Promise.withResolvers();
			const permit = new AbortController();
			const options = {
				originalPermit: permit.signal, originalControl: control, sourceRevision,
				assertProtectedLayout: () => true, onPeer: (peer) => admitted.resolve(peer),
			};
			launch = await preparePaseoP3StdioLaunch(options);
			relay = startRelay(root);
			const { stream, instance } = await admitted.promise;
			assert.equal(stream.readableFlowing, null);
			if (size === 1) {
				// A normal relay exit after stdin EOF confirms the byte was flushed
				// to the socket while nobody was reading the Host stream.
				relay.child.stdin.end(Buffer.from([0x42]));
				assert.deepEqual(await relay.exited, [0, null]);
			} else {
				if (size) {
					let writeFinished = false;
					assert.equal(relay.child.stdin.write(Buffer.alloc(size, 0x42), () => { writeFinished = true; }), false);
					await delay(50);
					assert.equal(writeFinished, false, "unread native bytes must face backpressure");
				}
				assert.ok(relay.child.kill());
				assert.deepEqual(await relay.exited, [null, "SIGTERM"]);
			}
			await Promise.race([
				launch.closed,
				delay(2_000, undefined, { signal: closeBudget.signal, ref: false })
					.then(() => assert.fail("relay exit did not close the unread p3 lease")),
			]);
			assert.equal(control.readyState, "open");
			assert.equal(permit.signal.aborted, false);
			assert.equal(stream.destroyed, true);
			assert.equal(stream.read(), null);
			await assert.rejects(new Promise((resolve, reject) => stream.write(Buffer.from([0x43]), (error) =>
				error ? reject(error) : resolve())), { code: "ERR_STREAM_DESTROYED" });
			await assert.rejects(preparePaseoP3StdioLaunch(options), unavailable);

			const again = Promise.withResolvers();
			next = await preparePaseoP3StdioLaunch({
				...options, originalPermit: new AbortController().signal, onPeer: (peer) => again.resolve(peer),
			});
			replacement = startRelay(root);
			const current = await again.promise;
			assert.notEqual(current.instance, instance);
			await delay(75);
			assert.equal(current.stream.destroyed, false);
			const bytes = once(current.stream, "data");
			replacement.child.stdin.write(Buffer.from([0x55]));
			assert.deepEqual((await bytes)[0], Buffer.from([0x55]));
		} finally {
			closeBudget.abort();
			for (const connection of [launch, next]) connection?.close();
			for (const child of [relay, replacement]) {
				if (child?.child.exitCode === null && child.child.signalCode === null) child.child.kill();
			}
			await Promise.all([launch?.closed, next?.closed, relay?.exited, replacement?.exited]);
			remote?.destroy();
			control?.destroy();
			await new Promise((resolve) => controls.close(resolve));
			await rm(root, { recursive: true, force: true });
		}
	});
}
