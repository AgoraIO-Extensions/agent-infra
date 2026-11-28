import { createPublicKey, publicEncrypt } from "node:crypto";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { createBrowserHandoffPageV1 } from "./browser-handoff-page.js";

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
