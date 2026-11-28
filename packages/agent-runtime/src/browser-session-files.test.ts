import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createBrowserSessionFilesV1 } from "./browser-session-files.js";
import {
	createRuntimeFileBridgeV1,
	type RuntimeFileBridgeBindingV1,
	readRuntimeFileResultReceiptV1,
} from "./runtime-file-bridge.js";
import { sandboxAttachmentRefV1 } from "./sandbox-attachments.js";

const inputId = "sample-1";
const inputBytes = Buffer.from("public sample\n");
const descriptor = (name: string, mediaType: string, bytes: Uint8Array) => ({
	name,
	mediaType,
	sizeBytes: bytes.length,
	sha256: createHash("sha256").update(bytes).digest("hex"),
});
const inputDescriptor = descriptor("sample.txt", "text/plain", inputBytes);
const ref = `.agent-infra/attachments/${sandboxAttachmentRefV1(inputId)}/sample.txt`;
const binding: RuntimeFileBridgeBindingV1 = {
	actorId: "owner",
	channelId: "web",
	agentId: "pi",
	conversationId: "c1",
	executionId: "e1",
	sessionGeneration: 1,
	grantId: "g1",
	expiresAt: 2000,
	inputFileIds: [inputId],
};
function stream(bytes: Uint8Array) {
	return new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(bytes);
			c.close();
		},
	});
}
function fixture() {
	let now = 1000;
	const inputs = vi.fn(async () => ({
		fileId: inputId,
		descriptor: inputDescriptor,
		body: stream(inputBytes),
	}));
	const results: Buffer[] = [];
	const bridge = createRuntimeFileBridgeV1({
		binding,
		now: () => now,
		isCurrent: () => true,
		isRevoked: () => false,
		readInput: inputs,
		writeResult: async (desc, body) => {
			results.push(Buffer.from(await new Response(body).arrayBuffer()));
			return {
				schemaVersion: 1,
				fileId: `result-${results.length}`,
				kind: "result",
				status: "available",
				descriptor: desc,
				createdAt: "2026-11-01T00:00:00Z",
				expiresAt: "2026-12-01T00:00:00Z",
			};
		},
	});
	const publish = vi.fn(
		async (receipt: Parameters<typeof readRuntimeFileResultReceiptV1>[0]) => {
			const scope = readRuntimeFileResultReceiptV1(receipt);
			expect(scope.binding).toEqual(binding);
			expect(scope.workspaceReference).toBeNull();
		},
	);
	const port = {
		...bridge,
		readBrowserInput: async (
			fileId: string,
			_operationRef: string,
			signal?: AbortSignal,
		) => ({
			...(await bridge.readInput(fileId, signal)),
			revalidate: bridge.revalidate,
		}),
	};
	return {
		files: createBrowserSessionFilesV1(port, [inputId], publish),
		inputs,
		results,
		publish,
		expire: () => {
			now = 2000;
		},
	};
}
it("reads bytes only for the current turn's exact attachment manifest reference", async () => {
	const f = fixture();
	const file = await f.files.readUpload(
		ref,
		inputBytes.length,
		"upload-action",
		new AbortController().signal,
	);
	expect(file).toMatchObject({
		descriptor: inputDescriptor,
		bytes: new Uint8Array(inputBytes),
	});
	await expect(
		f.files.readUpload(
			ref.replace("sample.txt", "another.txt"),
			100,
			"upload-action",
		),
	).rejects.toThrow();
	await expect(
		f.files.readUpload(
			"../another-conversation/sample.txt",
			100,
			"upload-action",
		),
	).rejects.toThrow();
	await expect(
		f.files.readUpload(ref, inputBytes.length - 1, "upload-action"),
	).rejects.toThrow();
	f.expire();
	expect(file.revalidate).toThrow();
	await expect(f.files.readUpload(ref, 100, "upload-action")).rejects.toThrow();
});
it("publishes the exact download and screenshot bytes as two confirmed results on the original execution", async () => {
	const f = fixture();
	const page = { pageId: "public-page", pageRevision: 2 };
	for (const [kind, name, mediaType, bytes] of [
		[
			"download",
			"sample.bin",
			"application/octet-stream",
			Buffer.from("site download"),
		],
		["screenshot", "screen.png", "image/png", Buffer.from([137, 80, 78, 71])],
	] as const) {
		const d = descriptor(name, mediaType, bytes);
		await expect(
			f.files.publish({ kind, descriptor: d, bytes, page }),
		).resolves.toMatchObject({ name, mediaType, sizeBytes: bytes.length });
	}
	expect(f.results).toEqual([
		Buffer.from("site download"),
		Buffer.from([137, 80, 78, 71]),
	]);
	expect(f.publish).toHaveBeenCalledTimes(2);
});
