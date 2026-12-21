import { createInterface } from "node:readline";
import { duplexPair } from "node:stream";
import { expect, test } from "vitest";

import { servePaseoConnectionStdio } from "./paseo-connection-stdio.js";

const tool = {
	name: "read_summary",
	description: "Read the current summary",
	inputSchema: { type: "object" as const },
};

const initialize = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "native-test", version: "1" },
	},
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
const call = {
	jsonrpc: "2.0",
	id: 3,
	method: "tools/call",
	params: { name: tool.name, arguments: { format: "brief" } },
};
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

test("serves only the approved catalog and delivers the confirmed result on the original stream", async () => {
	const [native, host] = duplexPair();
	const stop = new AbortController();
	const responses = createInterface({ input: native })[Symbol.asyncIterator]();
	const requests: unknown[] = [];
	const completed = servePaseoConnectionStdio(host, {
		signal: stop.signal,
		tools: [tool],
		async call(request) {
			requests.push(request);
			return {
				content: [{ type: "text", text: "approved result" }],
				isError: false,
			};
		},
	});
	try {
		const bytes = line(initialize);
		native.write(bytes.slice(0, 13));
		native.write(bytes.slice(13));
		expect(JSON.parse((await responses.next()).value ?? "")).toMatchObject({
			id: 1,
			result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
		});
		native.write(line(initialized) + line(list));
		expect(JSON.parse((await responses.next()).value ?? "")).toEqual({
			jsonrpc: "2.0",
			id: 2,
			result: { tools: [tool] },
		});
		native.write(line(call));
		expect(JSON.parse((await responses.next()).value ?? "")).toEqual({
			jsonrpc: "2.0",
			id: 3,
			result: {
				content: [{ type: "text", text: "approved result" }],
				isError: false,
			},
		});
		expect(requests).toEqual([
			{ rpcId: 3, name: tool.name, arguments: { format: "brief" } },
		]);
	} finally {
		stop.abort();
		native.destroy();
		await completed.drained;
	}
});

test.each([
	["batch", line([call])],
	["repeated ID", line({ ...call, id: list.id })],
	["unknown tool", line({ ...call, params: { name: "other" } })],
	[
		"invalid argument envelope",
		line({ ...call, params: { ...call.params, arguments: [] } }),
	],
	[
		"task request",
		line({ ...call, params: { ...call.params, task: { ttl: 100 } } }),
	],
	["oversized frame", " ".repeat(65_537)],
	["invalid UTF-8", Buffer.from([0xc0, 0xaf, 0x0a])],
	["two calls in one read", line(call) + line({ ...call, id: 4 })],
] as const)("closes before dispatching a %s", async (_name, bytes) => {
	const [native, host] = duplexPair();
	const responses = createInterface({ input: native })[Symbol.asyncIterator]();
	const invoked: unknown[] = [];
	const stop = new AbortController();
	const completed = servePaseoConnectionStdio(host, {
		signal: stop.signal,
		tools: [tool],
		async call(request) {
			invoked.push(request);
			return { content: [], isError: false };
		},
	});
	try {
		native.write(line(initialize));
		await responses.next();
		native.write(line(initialized) + line(list));
		await responses.next();
		native.write(bytes);
		await completed.drained;
		expect(invoked).toEqual([]);
	} finally {
		stop.abort();
		native.destroy();
		await completed.drained;
	}
});

test("drops a late reply when the original launch permit is revoked", async () => {
	const [native, host] = duplexPair();
	const responses = createInterface({ input: native })[Symbol.asyncIterator]();
	const stop = new AbortController();
	const received = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const completed = servePaseoConnectionStdio(host, {
		signal: stop.signal,
		tools: [tool],
		async call(_, signal) {
			received.resolve(signal);
			await release.promise;
			return {
				content: [{ type: "text", text: "late reply" }],
				isError: false,
			};
		},
	});
	try {
		native.write(line(initialize));
		await responses.next();
		native.write(line(initialized) + line(call));
		const original = await received.promise;
		stop.abort();
		await completed.closed;
		expect(original.aborted).toBe(true);
		release.resolve();
		expect((await responses.next()).done).toBe(true);
	} finally {
		stop.abort();
		release.resolve();
		native.destroy();
		await completed.drained;
	}
});
