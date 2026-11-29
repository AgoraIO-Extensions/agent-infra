import { createPublicKey, publicEncrypt } from "node:crypto";
import { existsSync } from "node:fs";
import type { BrowserHandoffPageInputV1 } from "@agent-infra/contracts/runtime";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { browserConformanceCapability } from "./browser-conformance.test-support.js";
import { watchHandoffEdits } from "./browser-handoff-input.js";
import { createBrowserHandoffPageV1 } from "./browser-handoff-page.js";
import { createBrowserObserveControllerV1 } from "./browser-observe.js";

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
				<label>Attachment<input type="file"></label>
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
			expect(await page.locator('input[type="file"]:focus').count()).toBe(1);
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
	"hides checked values and their labels in the Agent's readback after keyboard and pointer choices",
	async () => {
		const browser = await chromium.launch({
			executablePath: chromium.executablePath(),
		});
		const surface = createBrowserHandoffPageV1();
		try {
			const page = await browser.newPage();
			const url = "https://example.test/";
			const observer = createBrowserObserveControllerV1({
				context: page.context(),
				capability: browserConformanceCapability,
				redact: surface.redact,
				controlledFixture: {
					url,
					body: `
					<form>
						<label><input type="checkbox" value="evening-slot">Evening pickup</label>
						<input type="radio" name="desk" id="cedar" value="desk-cedar" aria-labelledby="desk-summary"><label for="cedar">Cedar desk</label>
						<span id="desk-summary" hidden>Cedar booking</span>
						<label><input type="radio" name="desk" value="desk-maple">Maple desk</label>
						<output>Receipt ready</output><button type="button">Review choices</button>
					</form>
					<script>
						document.querySelector("form").onchange = () => {
							const selected = [...document.querySelectorAll("input:checked")].flatMap(field => [field.value, field.labels[0].innerText.trim()]);
							const receipt = ["Receipt ready", ...selected].join(" / ");
							document.querySelector("output").textContent = receipt;
							const cedar = document.querySelector("#cedar");
							const summary = cedar.checked ? document.getElementById(cedar.getAttribute("aria-labelledby")).textContent : "";
							document.querySelector("button").setAttribute("aria-label", receipt + " / " + summary);
							if (cedar.checked) cedar.remove();
						};
					</script>`,
				},
			});
			const pageRef = await observer.navigate(url);
			const operate = (input: BrowserHandoffPageInputV1) =>
				surface.operate(
					page,
					() => pageRef.pageRevision,
					input,
					() => {},
					3000,
				);
			const view = await operate({ kind: "view" });
			const focus = await operate({
				kind: "key",
				frameId: view.frameId,
				key: "Tab",
			});
			const checked = await operate({
				kind: "key",
				frameId: focus.frameId,
				key: "Space",
			});
			const label = await page.locator('label[for="cedar"]').boundingBox();
			if (!label) throw new Error("Missing radio label");
			await operate({
				kind: "click",
				frameId: checked.frameId,
				x: Math.round(label.x + label.width / 2),
				y: Math.round(label.y + label.height / 2),
			});
			expect(await page.locator("output").innerText()).toBe(
				"Receipt ready / evening-slot / Evening pickup / desk-cedar / Cedar desk",
			);
			surface.clearFrame();
			const observation = await observer.observe(pageRef);
			const receipt =
				"Receipt ready / [redacted] / [redacted] / [redacted] / [redacted]";
			expect(observation.text).toContain(receipt);
			expect(
				observation.elements.find((element) => element.role === "button")?.name,
			).toBe(`${receipt} / [redacted]`);
			expect(observation.text).toContain("Maple desk");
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
	"distinguishes passing a populated file control from changing its native selection",
	async () => {
		const browser = await chromium.launch({
			executablePath: chromium.executablePath(),
		});
		try {
			const page = await browser.newPage();
			await page.setContent('<input type="file"><button>Return</button>');
			const file = page.locator("input[type=file]");
			const sample = {
				name: "first.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("sample"),
			};
			await file.setInputFiles(sample);
			const focused = await watchHandoffEdits(page);
			await page.keyboard.press("Tab");
			await page.keyboard.press("Tab");
			expect(await focused()).toEqual([[]]);
			const changed = await watchHandoffEdits(page);
			const chooser = page.waitForEvent("filechooser");
			await file.click();
			await (await chooser).setFiles({ ...sample, name: "second.txt" });
			expect(await changed()).toEqual([null]);
		} finally {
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
			await page.setContent(
				`<input type="password" value="${"x".repeat(4100)}">`,
			);
			const field = page.locator("input");
			await field.focus();
			const operate = (command: BrowserHandoffPageInputV1) =>
				surface.operate(
					page,
					() => 1,
					command,
					() => {},
					3000,
				);
			const view = await operate({ kind: "view" });
			const refocused = await operate({
				kind: "key",
				frameId: view.frameId,
				key: "Tab",
			});
			expect(surface.redact("Receipt ready")).toBe("Receipt ready");
			const focused = await operate({
				kind: "key",
				frameId: refocused.frameId,
				key: "Shift+Tab",
			});
			await field.evaluate((input) =>
				input.setSelectionRange(input.value.length, input.value.length),
			);
			await operate({
				kind: "key",
				frameId: focused.frameId,
				key: "Backspace",
			});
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
