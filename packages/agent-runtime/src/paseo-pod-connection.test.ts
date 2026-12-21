import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, PassThrough } from "node:stream";
import { expect, it } from "vitest";
import {
	bridgePaseoPodConnectionV1,
	listenPaseoPodConnectionV1,
} from "./paseo-pod-connection.js";

const instance = "dd113a32-dcb0-4c57-8344-720f7fa49ca6";

it("bridges the registered instance over a separate byte stream and rejects a second connection", async () => {
	const dir = await mkdtemp(join(tmpdir(), "paseo-pod-"));
	const path = join(dir, "connection.sock");
	const original = new AbortController();
	const native = duplexPair();
	const receive = new PassThrough();
	const host = await listenPaseoPodConnectionV1(
		path,
		original.signal,
		(peer) => {
			expect(peer.instance).toBe(instance);
			peer.stream.pipe(receive);
			peer.stream.write(Buffer.from([0, 0xff, 10]));
		},
	);
	const companion = createConnection(path);
	try {
		await host.connected;
		const competing = createConnection(path);
		competing.on("error", () => {});
		await once(competing, "close").catch(() => {});
		competing.destroy();
		const reply = once(native[0], "data");
		await bridgePaseoPodConnectionV1(
			companion,
			{ instance, stream: native[1] },
			original.signal,
		);
		expect((await reply)[0]).toEqual(Buffer.from([0, 0xff, 10]));
		const payload = Buffer.from([10, 0x80, 0, 10]);
		const input = once(receive, "data");
		native[0].write(payload);
		expect((await input)[0]).toEqual(payload);
		const ended = once(native[1], "close");
		original.abort();
		await host.closed;
		await ended;
	} finally {
		original.abort();
		companion.destroy();
		native[0].destroy();
		native[1].destroy();
		await rm(dir, { recursive: true, force: true });
	}
});

it("closes on unknown instance frames before opening the Host protocol", async () => {
	const dir = await mkdtemp(join(tmpdir(), "paseo-pod-"));
	const path = join(dir, "connection.sock");
	const original = new AbortController();
	let admitted = 0;
	const host = await listenPaseoPodConnectionV1(path, original.signal, () => {
		admitted++;
	});
	const companion = createConnection(path);
	try {
		await host.connected;
		companion.write("x".repeat(36));
		await host.closed;
		expect(admitted).toBe(0);
	} finally {
		original.abort();
		companion.destroy();
		await rm(dir, { recursive: true, force: true });
	}
});
