import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { openPiRpc } from "./pi-rpc.js";
import {
	legacyPiDigest,
	type PiFrame,
	PiImageDigest,
	piJsonLines,
} from "./pi-rpc-frame.js";

function parsePiRpcFrame(bytes: Buffer, legacyCount?: number) {
	const frames: PiFrame[] = [];
	const parser = piJsonLines((frame) => frames.push(frame), { legacyCount });
	for (let offset = 0; offset < bytes.length; offset += 32561)
		parser.write(bytes.subarray(offset, offset + 32561));
	parser.end();
	expect(frames).toHaveLength(1);
	const frame = frames[0];
	if (!frame) throw new Error("Expected a native frame");
	return frame;
}

const { spawnNativeProcess } = vi.hoisted(() => ({
	spawnNativeProcess: vi.fn(),
}));
vi.mock("./native-process.js", () => ({ spawnNativeProcess }));

it("keeps the metadata limit and the original Read outcome on image-bearing RPC frames", () => {
	const encode = (frame: unknown) => Buffer.from(JSON.stringify(frame));
	const image = {
		type: "image",
		mimeType: "image/png",
		data: "A".repeat(1_048_576),
	};
	const result = {
		type: "tool_execution_end",
		toolCallId: "read-current",
		toolName: "read",
		result: { content: [image] },
		isError: true,
	};
	expect(parsePiRpcFrame(encode(result))).toMatchObject({
		toolCallId: "read-current",
		toolName: "read",
		isError: true,
	});
	expect(() =>
		parsePiRpcFrame(
			encode({
				...result,
				result: { content: [{ type: "text", text: image.data }] },
			}),
		),
	).toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE");
});

it("projects image bytes from an aggregate RPC record and verifies a legacy prefix", () => {
	const data = "A".repeat(540_652);
	const digest = createHash("sha256").update(data).digest("hex");
	const messages = ["read-first", "read-second"].map((toolCallId) => ({
		role: "toolResult",
		toolCallId,
		content: [{ type: "image", mimeType: "image/png", data }],
	}));
	const projected = messages.map((message) => ({
		...message,
		content: [
			{ type: "image", mimeType: "image/png", data: new PiImageDigest(digest) },
		],
	}));
	const parse = (frame: PiFrame, legacyCount?: number) =>
		parsePiRpcFrame(Buffer.from(JSON.stringify(frame)), legacyCount);
	expect(parse({ type: "agent_end", messages }).messages).toEqual(projected);
	expect(
		parse({ type: "turn_end", toolResults: messages }).toolResults,
	).toEqual(projected);
	const response = parse(
		{ type: "response", command: "get_messages", data: { messages } },
		1,
	).data as { messages: unknown[] };
	expect(response.messages).toEqual(projected);
	expect(legacyPiDigest(response)).toBe(
		createHash("sha256")
			.update(JSON.stringify(messages.slice(0, 1)))
			.digest("hex"),
	);
});

it("consumes nine model-sized images without buffering the aggregate RPC history", () => {
	const data = "A".repeat(4_668_552);
	const result = Buffer.from(
		JSON.stringify({
			role: "toolResult",
			content: [{ type: "image", data, mimeType: "image/png" }],
		}),
	);
	let messages: unknown[] | undefined;
	const lines = piJsonLines((frame) => {
		messages = frame.messages as unknown[];
	});
	lines.write(Buffer.from('{"type":"agent_end","messages":['));
	for (let i = 0; i < 9; i++) {
		if (i) lines.write(Buffer.from(","));
		lines.write(result);
	}
	lines.write(Buffer.from("]}\n"));
	expect(messages).toHaveLength(9);
	expect(JSON.stringify(messages).length).toBeLessThan(2048);
});

it.each([false, true])(
	"keeps ordinary request failures separate from invalid correlation (mismatch: %s)",
	async (mismatch) => {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const ownedClose = vi.fn().mockResolvedValue(undefined);
		const onExit = vi.fn();
		spawnNativeProcess.mockResolvedValue({
			child: { stdin, stdout },
			close: ownedClose,
			exited: new Promise<void>(() => {}),
		});
		const rpc = await openPiRpc(
			"synthetic-directory",
			"synthetic-workspace",
			{ command: "synthetic", args: [], env: {} },
			() => {},
			onExit,
		);
		try {
			const first = expect(rpc.request("get_state")).rejects.toThrow(
				"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
			);
			const request = JSON.parse(stdin.read().toString());
			const other = rpc.request("get_messages");
			const otherRequest = JSON.parse(stdin.read().toString());
			const otherResult = mismatch
				? expect(other).rejects.toThrow("RUNTIME_NATIVE_SESSION_UNAVAILABLE")
				: expect(other).resolves.toEqual({ messages: [] });
			stdout.write(
				`${JSON.stringify({ type: "response", id: request.id, command: mismatch ? "abort" : "get_state", success: false })}\n`,
			);
			await first;
			expect(rpc.reusable()).toBe(!mismatch);
			stdout.write(
				`${JSON.stringify({ type: "response", id: otherRequest.id, command: "get_messages", success: true, data: { messages: [] } })}\n`,
			);
			await otherResult;
			expect(onExit).toHaveBeenCalledTimes(mismatch ? 1 : 0);
			expect(ownedClose).toHaveBeenCalledTimes(mismatch ? 1 : 0);
		} finally {
			await rpc.close();
			stdin.destroy();
			stdout.destroy();
		}
	},
);

it("releases the model transport even when owned process cleanup fails", async () => {
	const cleanupError = new Error("synthetic ownership cleanup failure");
	const ownedClose = vi.fn().mockRejectedValue(cleanupError);
	const launchClose = vi.fn().mockResolvedValue(undefined);
	const onExit = vi.fn();
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	spawnNativeProcess.mockResolvedValue({
		child: { stdin, stdout },
		close: ownedClose,
		exited: new Promise<void>(() => {}),
	});
	const rpc = await openPiRpc(
		"synthetic-directory",
		"synthetic-workspace",
		{ command: "synthetic", args: [], env: {}, close: launchClose },
		() => {},
		onExit,
	);
	const pending = expect(rpc.request("get_state")).rejects.toThrow(
		"RUNTIME_NATIVE_SESSION_UNAVAILABLE",
	);
	await expect(rpc.close()).rejects.toBe(cleanupError);
	await pending;
	await expect(rpc.close()).rejects.toBe(cleanupError);
	expect(ownedClose).toHaveBeenCalledTimes(1);
	expect(launchClose).toHaveBeenCalledTimes(1);
	expect(onExit).toHaveBeenCalledTimes(1);
	expect(rpc.reusable()).toBe(false);
	stdin.destroy();
	stdout.destroy();
});
