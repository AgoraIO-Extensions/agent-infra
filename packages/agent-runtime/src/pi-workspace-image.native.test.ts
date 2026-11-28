import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import type { RuntimeExternalActionAuthorization } from "./driver.js";
import { openMessagesRuntimeDriverConformanceFixture } from "./messages-runtime-driver.test-support.js";

const pixel =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwa9gBAAJeAW952qnkAAAAAElFTkSuQmCC";
const png = Buffer.from(pixel, "base64");
const chart = makeRgbPng(768, 480);
const model = "claude-sonnet-4-6";
const expectedImage = (bytes: Buffer) =>
	expect.arrayContaining([
		{
			type: "image",
			source: {
				type: "base64",
				media_type: "image/png",
				data: bytes.toString("base64"),
			},
		},
	]);

it.each([
	{
		file: "chart",
		bytes: png,
		model,
		result: expectedImage(png),
	},
	{
		file: "large.png",
		bytes: chart,
		model,
		result: expectedImage(chart),
	},
	{
		file: "notes.png",
		bytes: Buffer.from("Weekly status"),
		model,
		result: "Weekly status",
	},
	{
		file: "chart.png",
		bytes: png,
		model: "private-text-model",
		result: expect.stringContaining(
			"tool image omitted: model does not support images",
		),
	},
])(
	"delivers the native Read of $file to $model under the same execution",
	async ({ file, bytes, model, result }) => {
		const root = await mkdtemp(join(tmpdir(), "pi-image-read-"));
		let prepared = false;
		const revalidate = vi.fn<(operationRef: string) => void>();
		const authorize = vi.fn(
			async (action: RuntimeExternalActionAuthorization) => {
				if (!prepared) {
					await writeFile(
						join(root, action.nativeSessionRef, "workspace", file),
						bytes,
					);
					prepared = true;
				}
				return {
					relayKey: "synthetic-primary-credential",
					revalidate: () => revalidate(action.operationRef),
				};
			},
		);
		const fixture = await openMessagesRuntimeDriverConformanceFixture(
			root,
			false,
			"pi",
			authorize,
			model,
		);
		try {
			const question = `Read ${file} from my workspace.`;
			fixture.nextTool("read", { path: file });
			const response = await fixture.driver.execute({
				schemaVersion: 2,
				kind: "submit-turn",
				agentId: "agent-a",
				conversationId: "conversation-image",
				sessionGeneration: 1,
				executionId: "execution-image",
				turnId: "turn-image",
				operationId: "operation-image",
				input: { text: question, attachments: [] },
				selection: {
					schemaVersion: 1,
					modelOptionId: "model-option-primary",
					reasoningLevel: "high",
				},
			});
			expect(response.result.outcome).toBe("accepted");
			await vi.waitFor(() => expect(fixture.modelRequests()).toHaveLength(2), {
				timeout: 10_000,
			});
			await fixture.completeStopAsCompleted();
			expect(fixture.modelRequests()[1]?.messages).toMatchObject([
				{ role: "user", content: [{ type: "text", text: question }] },
				{
					role: "assistant",
					content: [{ type: "tool_use", name: "read", id: "tool_1" }],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "tool_1",
							is_error: false,
							content: result,
						},
					],
				},
			]);
			const ref = response.nativeSessionRef;
			const before = await fixture.driver.replayEvents(ref, "execution-image");
			await fixture.restart();
			expect(await fixture.driver.getStatus(ref, "execution-image")).toBe(
				"completed",
			);
			expect(await fixture.driver.replayEvents(ref, "execution-image")).toEqual(
				before,
			);
			expect(fixture.modelRequests()).toHaveLength(2);
			const operations = authorize.mock.calls.map(
				([action]) => action.operationRef,
			);
			expect(new Set(operations).size).toBe(2);
			expect(revalidate.mock.calls.map(([operation]) => operation)).toEqual(
				operations,
			);
			expect(
				authorize.mock.calls.map(([action]) => [
					action.kind,
					action.executionId,
				]),
			).toEqual([
				["model", "execution-image"],
				["model", "execution-image"],
			]);
		} finally {
			await fixture.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);

function makeRgbPng(width: number, height: number) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const chunk = (name: string, data: Buffer) => {
		const contents = Buffer.concat([Buffer.from(name), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(contents));
		return Buffer.concat([length, contents, crc]);
	};
	const scanlines = Buffer.alloc(height * (1 + 3 * width));
	return Buffer.concat([
		png.subarray(0, 8),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(scanlines, { level: 0 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
