import { createHash, createPublicKey, publicEncrypt } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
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

it
	.skipIf(!existsSync(chromium.executablePath()))
	.each([
		"automatic",
		"explicit",
		"operator submit",
		"same document",
		"changed document",
		"expired file",
		"missing receipt",
	] as const)(
	"transfers a signed sample through a %s Chromium form",
	async (submission) => {
		const root = await mkdtemp(join(tmpdir(), "browser-files-chromium-"));
		const uploaded: Buffer[] = [];
		const uploadedNames: string[] = [];
		const sample = Buffer.from("synthetic browser file\n");
		const download = Buffer.from("site generated data\n");
		const server = createServer(async (request, response) => {
			if (request.method === "GET" && request.url === "/") {
				response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
				const automatic =
					submission === "automatic" || submission === "missing receipt";
				const change = automatic ? 'onchange="this.form.requestSubmit()"' : "";
				response.end(
					`<h1>Page marker 4626</h1><form action="/upload" method="post" enctype="multipart/form-data"><input name="sample" type="file" aria-label="Upload sample" ${change}><button>Submit attachment</button></form><a href="/download">Download sample</a>`,
				);
			} else if (request.method === "POST" && request.url === "/upload") {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.from(chunk));
				const form = await new Response(Buffer.concat(chunks), {
					headers: { "content-type": String(request.headers["content-type"]) },
				}).formData();
				const file = form.get("sample");
				if (!(file instanceof File)) {
					response.writeHead(400);
					response.end();
					return;
				}
				uploaded.push(Buffer.from(await file.arrayBuffer()));
				uploadedNames.push(file.name);
				if (submission === "operator submit") response.writeHead(204);
				else if (submission === "missing receipt") response.writeHead(200);
				else
					response.writeHead(201, { location: "/receipt", etag: '"sample-1"' });
				response.end();
			} else if (request.method === "GET" && request.url === "/download") {
				response.writeHead(200, {
					"content-type": "application/octet-stream",
					"content-disposition": 'attachment; filename="site.txt"',
				});
				response.end(download);
			} else {
				response.writeHead(404);
				response.end();
			}
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const origin = `http://browser-files.example.test:${(server.address() as AddressInfo).port}/`;
		const binding = browserConformanceBinding;
		const capability = {
			...browserConformanceCapability,
			policy: {
				...browserConformanceCapability.policy,
				maxScreenshotBytes: 1_000_000,
				allowedOrigins: [origin],
			},
		};
		const manager = createBrowserContextManagerV1({
			sandboxRoot: root,
			browserType: {
				launchPersistentContext: (directory, options) =>
					chromium.launchPersistentContext(directory, {
						...options,
						args: [
							"--no-proxy-server",
							"--host-resolver-rules=MAP browser-files.example.test 127.0.0.1",
						],
					}),
			},
			executablePath: chromium.executablePath(),
		});
		const session = createBrowserSessionControllerV1({
			readOnlyWeb: true,
			manager,
			binding,
			capability,
		});
		const exportAllowed = vi.fn(
			(
				page: Parameters<
					NonNullable<typeof session.assertFileExportAllowed>
				>[0],
			) => session.assertFileExportAllowed?.(page),
		);
		const driver = createBrowserSessionDriverContextV1({
			session: { ...session, assertFileExportAllowed: exportAllowed },
			capability,
			binding,
			subjectId: "owner",
		});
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
		let authorized = true;
		const checkGrant = vi.fn(() => {
			if (!authorized) throw new Error("expired file");
		});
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
						revalidate: checkGrant,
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
		const selectionRequest = new AbortController();
		try {
			const browser = await manager.acquire(binding, capability);
			const page = browser.pages()[0] ?? (await browser.newPage());
			let observed = await session.observe(await session.navigate(origin));
			expect(observed.text).toContain("Page marker 4626");
			const [input] = observed.elements;
			let [, button, link] = observed.elements;
			if (!input || !button || !link)
				throw new Error("browser controls missing");
			const invoke = (
				kind: string,
				fields: Record<string, unknown> = {},
				id = kind,
			) => {
				const request = browserConformanceRequest({
					tool: kind === "click" ? "browser_interact" : "browser_files",
					actionId: `action-${id}`,
					operationRef: `operation-${id}`,
					attemptRef: `attempt-${id}`,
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
			const localSelected = vi.fn(async () => {});
			async function confirm(kind: "upload" | "click") {
				const request = browserConformanceRequest({
					actionId: `action-${kind}`,
					operationRef: `operation-${kind}`,
					attemptRef: `attempt-${kind}`,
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
				return driver.executeSideEffect!(
					{
						command: "confirm",
						observeFileSelection: localSelected,
						binding: {
							...executionBinding,
							confirmationId: record.confirmation.confirmationId,
							actionId: request.actionId,
							operationRef: request.operationRef,
							attemptRef: request.attemptRef,
						},
					},
					kind === "upload" ? selectionRequest.signal : signal,
				);
			}
			const selectedResult = await confirm("upload");
			if (submission === "missing receipt") {
				expect(selectedResult.phase).toBe("unknown");
				expect(localSelected).not.toHaveBeenCalled();
				const replay = await invoke("upload", {
					elementId: input.elementId,
					attachmentRef: ref,
				});
				expect(replay.phase).toBe("unknown");
				expect(reads).toBe(1);
				expect(uploaded).toEqual([sample]);
				expect(uploadedNames).toEqual([descriptor.name]);
				return;
			}
			expect(selectedResult.phase).toBe("completed");
			if (submission !== "automatic") {
				selectionRequest.abort();
				expect(localSelected).toHaveBeenCalledOnce();
				expect(uploaded).toEqual([]);
				if (submission === "operator submit") {
					const frame = await session.handoffPage!({ kind: "view" }, () => {});
					const box = await page
						.getByRole("button", { name: "Submit attachment" })
						.boundingBox();
					if (!box) throw new Error("submit button missing");
					const previousChecks = checkGrant.mock.calls.length;
					await session.handoffPage!(
						{
							kind: "click",
							frameId: frame.frameId,
							x: Math.floor(box.x + box.width / 2),
							y: Math.floor(box.y + box.height / 2),
						},
						() => {},
					);
					expect(checkGrant.mock.calls.length).toBeGreaterThan(previousChecks);
					expect(uploaded).toEqual([sample]);
					expect(uploadedNames).toEqual([descriptor.name]);
					return;
				}
				if (
					submission === "same document" ||
					submission === "changed document"
				) {
					if (submission === "changed document") await page.reload();
					else await page.goto(origin + "#review");
					const current = session.currentPage?.();
					if (!current) throw new Error("current page missing");
					observed = await session.observe(current);
					[, button, link] = observed.elements;
					if (!button || !link) throw new Error("form controls missing");
					const selectedCount = await page
						.locator("input")
						.evaluate((node) => node.files?.length);
					expect(selectedCount).toBe(submission === "changed document" ? 0 : 1);
					if (submission === "changed document") authorized = false;
				}
				const proposed = await invoke("click", { elementId: button.elementId });
				expect(proposed.failureCode).toBe(
					"BROWSER_SIDE_EFFECT_CONFIRMATION_REQUIRED",
				);
				expect(uploaded).toEqual([]);
				if (submission === "expired file") authorized = false;
				const previousChecks = checkGrant.mock.calls.length;
				const sent = await confirm("click");
				if (submission === "same document")
					expect(checkGrant.mock.calls.length).toBeGreaterThan(previousChecks);
				if (submission === "changed document") {
					expect(sent.phase).toBe("completed");
					expect(uploaded).toEqual([Buffer.alloc(0)]);
					return;
				}
				if (!authorized) {
					expect(sent).toMatchObject({
						phase: "failed",
						failureCode: "BROWSER_UPLOAD_FILE_UNAUTHORIZED",
					});
					expect(uploaded).toEqual([]);
					return;
				}
				expect(sent.phase, sent.failureCode).toBe("completed");
			} else expect(localSelected).not.toHaveBeenCalled();
			expect(reads).toBe(1);
			expect(uploaded).toEqual([sample]);
			expect(uploadedNames).toEqual([descriptor.name]);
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
			expect(exportAllowed).toHaveBeenCalledTimes(4);
			expect(published.get("site.txt")).toEqual(download);
			const png = published.get(`screenshot-${observed.page.pageRevision}.png`);
			expect(png?.subarray(0, 8)).toEqual(
				Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
			);
			expect(png).toEqual(await page.screenshot({ type: "png" }));
			const marker = "synthetic-owner-field";
			const frame = await session.handoffPage!({ kind: "view" }, () => {});
			const sealedText = publicEncrypt(
				{
					key: createPublicKey({
						key: Buffer.from(frame.inputKey, "base64"),
						type: "spki",
						format: "der",
					}),
					oaepHash: "sha256",
					oaepLabel: Buffer.from(frame.frameId),
				},
				Buffer.from(marker),
			).toString("base64");
			await session.handoffPage!(
				{ kind: "input", frameId: frame.frameId, sealedText },
				() => {},
			);
			const blocked = await invoke(
				"download",
				{ elementId: link.elementId },
				"private-download",
			);
			expect(blocked.success).toBe(false);
			expect(blocked.contentItems).toEqual([]);
			expect(published.size).toBe(2);
			expect(recorded).toEqual([
				"site.txt",
				`screenshot-${observed.page.pageRevision}.png`,
			]);
		} finally {
			await session.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
