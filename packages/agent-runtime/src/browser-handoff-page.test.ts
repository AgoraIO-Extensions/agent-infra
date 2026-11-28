import { createPublicKey, publicEncrypt } from "node:crypto";
import { existsSync } from "node:fs";
import type { BrowserHandoffPageInputV1 } from "@agent-infra/contracts/runtime";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { createBrowserHandoffPageV1 } from "./browser-handoff-page.js";

it.runIf(existsSync(chromium.executablePath()))(
	"protects native edits across keyboard, pointer and focus changes while preserving the public receipt",
	async () => {
		const browser = await chromium.launch({
			executablePath: chromium.executablePath(),
		});
		const surface = createBrowserHandoffPageV1();
		try {
			const page = await browser.newPage();
			await page.setContent(`
				<label>Counter<input id="counter" type="number" value="54612"></label>
				<label>Region<select size="2" oninput="document.querySelector('button').focus()">
					<option value="region-first" selected>First region</option>
					<option value="region-second">Second region</option>
				</select></label>
				<label>Volume<input type="range" min="2500" max="2900" value="2510"></label>
				<button>Finish</button><output>Public receipt ready</output>
				<a href="https://handoff.test/receipt">Open receipt</a>
			`);
			const operate = (command: BrowserHandoffPageInputV1) =>
				surface.operate(
					page,
					() => 7,
					command,
					() => {},
					3000,
				);
			let view = await operate({ kind: "view" });
			const key = async (
				key: Extract<BrowserHandoffPageInputV1, { kind: "key" }>["key"],
			) => {
				view = await operate({ kind: "key", frameId: view.frameId, key });
			};
			await key("Tab");
			expect(await page.locator("#counter:focus").count()).toBe(1);
			expect(surface.redact("54612")).toBe("54612");
			expect(() => surface.assertFileExportAllowed(page)).not.toThrow();
			await key("ArrowUp");
			expect(await page.locator("#counter").inputValue()).toBe("54613");
			expect(surface.redact("54613")).toBe("[redacted]");
			expect(() => surface.assertFileExportAllowed(page)).toThrow(
				"PRIVATE_PAGE",
			);
			await key("Tab");
			await key("ArrowDown");
			expect(await page.locator("button:focus").count()).toBe(1);
			expect(await page.locator("select").inputValue()).toBe("region-second");
			expect(surface.redact("region-second / Second region")).toBe(
				"[redacted] / [redacted]",
			);
			const range = page.locator('input[type="range"]');
			const box = await range.boundingBox();
			if (!box) throw new Error("Missing range control");
			view = await operate({
				kind: "click",
				frameId: view.frameId,
				x: Math.round(box.x + box.width / 2),
				y: Math.round(box.y + box.height / 2),
			});
			const volume = await range.inputValue();
			expect(volume).not.toBe("2510");
			expect(surface.redact(volume)).toBe("[redacted]");
			expect(surface.redact(await page.locator("output").innerText())).toBe(
				"Public receipt ready",
			);
			await page.route("https://handoff.test/receipt", (route) =>
				route.fulfill({
					contentType: "text/html",
					body: "<output>Navigation receipt ready</output>",
				}),
			);
			const link = await page.getByRole("link").boundingBox();
			if (!link) throw new Error("Missing receipt link");
			await operate({
				kind: "click",
				frameId: view.frameId,
				x: Math.round(link.x + link.width / 2),
				y: Math.round(link.y + link.height / 2),
			});
			surface.clearFrame();
			expect(surface.redact(await page.locator("output").innerText())).toBe(
				"Navigation receipt ready",
			);
			expect(surface.redact(volume)).toBe("[redacted]");
		} finally {
			surface.close();
			await browser.close();
		}
	},
	20_000,
);

it.runIf(existsSync(chromium.executablePath()))(
	"hides the observation when an edited credential control exceeds the tracking limit",
	async () => {
		const browser = await chromium.launch({
			executablePath: chromium.executablePath(),
		});
		const surface = createBrowserHandoffPageV1();
		try {
			const page = await browser.newPage();
			await page.setContent('<input type="password">');
			const field = page.locator("input");
			await field.fill("x".repeat(4100));
			const operate = (command: BrowserHandoffPageInputV1) =>
				surface.operate(
					page,
					() => 1,
					command,
					() => {},
					3000,
				);
			const view = await operate({ kind: "view" });
			await operate({ kind: "key", frameId: view.frameId, key: "Backspace" });
			const edited = await field.inputValue();
			expect(edited.length).toBe(4099);
			expect(surface.redact(edited)).toBe("[redacted]");
			expect(() => surface.assertFileExportAllowed(page)).toThrow(
				"PRIVATE_PAGE",
			);
		} finally {
			surface.close();
			await browser.close();
		}
	},
	20_000,
);

it.runIf(existsSync(chromium.executablePath()))(
	"operates the rendered original page once per frame and redacts owner text after return",
	async () => {
		const browser = await chromium.launch({
			executablePath: chromium.executablePath(),
		});
		const surface = createBrowserHandoffPageV1();
		let authorized = true;
		const check = () => {
			if (!authorized) throw new Error("REVOKED");
		};
		try {
			const page = await browser.newPage({
				viewport: { width: 320, height: 200 },
			});
			await page.setContent(
				'<label>Manual test <input type="password"></label><button type="button" onclick="document.querySelector(\'output\').textContent=\'Complete\'">Finish</button><output></output>',
			);
			expect(() => surface.assertFileExportAllowed(page)).not.toThrow();
			const view = await surface.operate(
				page,
				() => 7,
				{ kind: "view" },
				check,
				3000,
			);
			expect(Buffer.from(view.jpeg, "base64").subarray(0, 3)).toEqual(
				Buffer.from([255, 216, 255]),
			);
			const click = async (frameId: string, selector: string) => {
				const box = await page.locator(selector).boundingBox();
				if (!box) throw new Error("Missing control");
				return surface.operate(
					page,
					() => 7,
					{
						kind: "click",
						frameId,
						x: Math.floor(box.x + box.width / 2),
						y: Math.floor(box.y + box.height / 2),
					},
					check,
					3000,
				);
			};
			const focused = await click(view.frameId, "input");
			await expect(click(view.frameId, "button")).rejects.toThrow("STALE");
			const marker = "synthetic-owner-field";
			const sealedText = publicEncrypt(
				{
					key: createPublicKey({
						key: Buffer.from(focused.inputKey, "base64"),
						type: "spki",
						format: "der",
					}),
					oaepHash: "sha256",
					oaepLabel: Buffer.from(focused.frameId),
				},
				Buffer.from(marker),
			).toString("base64");
			const filled = await surface.operate(
				page,
				() => 7,
				{ kind: "input", frameId: focused.frameId, sealedText },
				check,
				3000,
			);
			expect(await page.locator("input").inputValue()).toBe(marker);
			const corrected = await surface.operate(
				page,
				() => 7,
				{ kind: "key", frameId: filled.frameId, key: "Backspace" },
				check,
				3000,
			);
			const editedMarker = marker.slice(0, -1);
			expect(await page.locator("input").inputValue()).toBe(editedMarker);
			expect(surface.redact(editedMarker)).toBe("[redacted]");
			await click(corrected.frameId, "button");
			expect(await page.locator("output").innerText()).toBe("Complete");
			expect(surface.redact(marker)).toBe("[redacted]");
			expect(() => surface.assertFileExportAllowed(page)).toThrow(
				"BROWSER_HANDOFF_PRIVATE_PAGE",
			);
			const other = await browser.newPage();
			expect(() => surface.assertFileExportAllowed(other)).not.toThrow();
			authorized = false;
			await expect(
				surface.operate(page, () => 7, { kind: "view" }, check, 3000),
			).rejects.toThrow("REVOKED");
		} finally {
			surface.close();
			await browser.close();
		}
	},
	20_000,
);
