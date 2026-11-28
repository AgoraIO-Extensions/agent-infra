import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import {
	browserConformanceBinding,
	browserConformanceCapability,
	browserConformanceRequest,
} from "./browser-conformance.test-support.js";
import { createBrowserContextManagerV1 } from "./browser-context.js";
import { createBrowserSessionDriverContextV1 } from "./browser-driver-context.js";
import { createBrowserSessionControllerV1 } from "./browser-session.js";
import { createBrowserSessionFilesV1 } from "./browser-session-files.js";
import { createRuntimeFileResultReceiptV1 } from "./runtime-file-bridge.js";
import { sandboxAttachmentRefV1 } from "./sandbox-attachments.js";

it.skipIf(!existsSync(chromium.executablePath()))(
	"transfers the signed text sample, actual download and page PNG through Chromium and the execution file bridge",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "browser-files-chromium-"));
		const binding = browserConformanceBinding;
		const capability = {
			...browserConformanceCapability,
			policy: {
				...browserConformanceCapability.policy,
				maxScreenshotBytes: 1_000_000,
			},
		};
		const manager = createBrowserContextManagerV1({
			sandboxRoot: root,
			browserType: chromium,
			executablePath: chromium.executablePath(),
		});
		const session = createBrowserSessionControllerV1({
			manager,
			binding,
			capability,
		});
		const driver = createBrowserSessionDriverContextV1({
			session,
			capability,
			binding,
			subjectId: "owner",
		});
		const origin = "https://example.test/";
		const sample = Buffer.from("synthetic browser file\n");
		const download = Buffer.from("site generated data\n");
		const inputId = "signed-file";
		const ref = `.agent-infra/attachments/${sandboxAttachmentRefV1(inputId)}/notes.txt`;
		const descriptor = {
			name: "notes.txt",
			mediaType: "text/plain",
			sizeBytes: sample.length,
			sha256: createHash("sha256").update(sample).digest("hex"),
		};
		const executionId = "execution-conformance";
		const published = new Map<string, Buffer>();
		const recorded: string[] = [];
		let reads = 0;
		const files = createBrowserSessionFilesV1(
			{
				readInput: async () => {
					throw new Error("unexpected submit-time read");
				},
				revalidate: () => {},
				async readBrowserInput(fileId) {
					expect(fileId).toBe(inputId);
					reads++;
					return {
						fileId,
						descriptor,
						body: new Response(sample).body!,
						revalidate: () => {},
					};
				},
				async writeResult(result, body, options) {
					const bytes = Buffer.from(await new Response(body).arrayBuffer());
					expect(result.mediaType).toBe(
						result.name === "site.txt" ? "text/plain" : "image/png",
					);
					published.set(result.name, bytes);
					expect(createHash("sha256").update(bytes).digest("hex")).toBe(
						result.sha256,
					);
					return createRuntimeFileResultReceiptV1(
						{
							agentId: binding.agentId,
							conversationId: binding.conversationId,
							sessionGeneration: binding.sessionGeneration,
							actorId: "owner",
							channelId: "web",
							executionId,
							grantId: "grant",
							expiresAt: Date.now() + 60000,
							inputFileIds: [inputId],
						},
						{
							schemaVersion: 1,
							fileId: result.name,
							kind: "result",
							status: "available",
							descriptor: result,
							createdAt: new Date().toISOString(),
							expiresAt: new Date(Date.now() + 60000).toISOString(),
						},
						options,
					);
				},
			},
			[inputId],
			async (receipt) => {
				recorded.push(receipt.projection.fileId);
			},
		);
		const signal = new AbortController().signal;
		try {
			const browser = await manager.acquire(binding, capability);
			const page = browser.pages()[0] ?? (await browser.newPage());
			await page.route("**/*", async (route) => {
				if (route.request().url() === origin)
					await route.fulfill({
						contentType: "text/html",
						body: `<h1>Page marker 4626</h1><input type="file" aria-label="Upload sample"><a href="/download">Download sample</a>`,
					});
				else if (route.request().url() === new URL("download", origin).href)
					await route.fulfill({
						headers: {
							"content-type": "application/octet-stream",
							"content-disposition": 'attachment; filename="site.txt"',
						},
						body: download,
					});
				else await route.abort();
			});
			const observed = await session.observe(await session.navigate(origin));
			expect(observed.text).toContain("Page marker 4626");
			const [input, link] = observed.elements;
			if (!input || !link) throw new Error("browser controls missing");
			const invoke = (kind: string, fields: Record<string, unknown> = {}) => {
				const request = browserConformanceRequest({
					tool: "browser_files",
					actionId: `action-${kind}`,
					operationRef: `operation-${kind}`,
					attemptRef: `attempt-${kind}`,
					arguments: { ...observed.page, kind, ...fields },
				});
				return driver.executeTool!(
					{
						...request,
						binding: {
							...request.binding,
							pageRevision: observed.page.pageRevision,
						},
					},
					signal,
					undefined,
					files,
				);
			};
			const pending = await invoke("upload", {
				elementId: input.elementId,
				attachmentRef: ref,
			});
			expect(pending.failureCode).toBe(
				"BROWSER_SIDE_EFFECT_CONFIRMATION_REQUIRED",
			);
			expect(reads).toBe(0);
			const request = browserConformanceRequest({
				actionId: "action-upload",
				operationRef: "operation-upload",
				attemptRef: "attempt-upload",
			});
			const executionBinding = {
				...request.binding,
				pageRevision: observed.page.pageRevision,
			};
			const record = session.readAction({
				actionId: request.actionId,
				idempotencyKey: request.actionId,
				executionBinding,
			});
			if (!record?.confirmation)
				throw new Error("browser confirmation missing");
			await expect(
				driver.executeSideEffect!(
					{
						command: "confirm",
						binding: {
							...executionBinding,
							confirmationId: record.confirmation.confirmationId,
							actionId: request.actionId,
							operationRef: request.operationRef,
							attemptRef: request.attemptRef,
						},
					},
					signal,
				),
			).resolves.toMatchObject({ phase: "completed" });
			expect(reads).toBe(1);
			const selected = await page
				.locator("input")
				.evaluate(async (input) => await input.files?.[0]?.text());
			expect(selected).toBe(sample.toString());
			const downloaded = await invoke("download", {
				elementId: link.elementId,
			});
			expect(downloaded).toMatchObject({ phase: "completed" });
			await expect(invoke("screenshot")).resolves.toMatchObject({
				phase: "completed",
			});
			expect(published.get("site.txt")).toEqual(download);
			const png = published.get(`screenshot-${observed.page.pageRevision}.png`);
			expect(png?.subarray(0, 8)).toEqual(
				Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			);
			expect(png).toEqual(await page.screenshot({ type: "png" }));
			expect(recorded).toEqual([
				"site.txt",
				`screenshot-${observed.page.pageRevision}.png`,
			]);
		} finally {
			await session.close();
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
