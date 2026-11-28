import { generateKeyPair, privateDecrypt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
	type BrowserHandoffPageInputV1,
	BrowserHandoffPageInputV1Schema,
	type BrowserHandoffPageViewV1,
} from "@agent-infra/contracts/runtime";
import type { CDPSession, ElementHandle, Page } from "playwright-core";

const makeKey = promisify(generateKeyPair);
const maskStyle =
	"input,textarea,[contenteditable=true]{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:#475569!important}";

/** Chromium produces operator video frames in memory, separate from its File Grant screenshot operation. */
async function readViewportFrame(page: Page, timeout: number): Promise<string> {
	const masks: ElementHandle[] = [];
	let session: CDPSession | undefined;
	try {
		for (const frame of page.frames())
			masks.push(await frame.addStyleTag({ content: maskStyle }));
		session = await page.context().newCDPSession(page);
		const channel = session;
		const frame = await new Promise<{ data: string; sessionId: number }>(
			(resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error("BROWSER_HANDOFF_VIEW_UNAVAILABLE")),
					timeout,
				);
				channel.once("Page.screencastFrame", (value) => {
					clearTimeout(timer);
					resolve(value);
				});
				void channel
					.send("Page.startScreencast", {
						format: "jpeg",
						quality: 65,
						everyNthFrame: 1,
					})
					.catch((error) => {
						clearTimeout(timer);
						reject(error);
					});
			},
		);
		await session.send("Page.screencastFrameAck", {
			sessionId: frame.sessionId,
		});
		return frame.data;
	} finally {
		await session?.detach().catch(() => undefined);
		await Promise.all(
			masks.map(async (mask) => {
				try {
					await mask.evaluate((style) => style.remove());
				} catch {
					/* navigation discarded the document */
				}
				await mask.dispose();
			}),
		);
	}
}

/** A frame authorizes one gesture on the exact viewport the operator saw. */
export function createBrowserHandoffPageV1() {
	let frame:
		| {
				id: string;
				page: Page;
				revision: number;
				width: number;
				height: number;
		  }
		| undefined;
	let busy = false;
	let keys: ReturnType<typeof createKeys> | undefined;
	const privateInputs = new Set<string>();
	const privateOrigins = new WeakMap<Page, Set<string>>();
	let suppressObservation = false;

	function createKeys() {
		return makeKey("rsa", { modulusLength: 2048 });
	}

	function redact(value: string): string {
		if (suppressObservation) return value ? "[redacted]" : "";
		let safe = value;
		for (const field of [...privateInputs].sort((a, b) => b.length - a.length))
			safe = safe.replaceAll(field, "[redacted]");
		return safe;
	}

	// Read only the form control targeted by this owner gesture. The values live in this
	// controller until close and are used only to mask text that the page renders back.
	async function editField(
		page: Page,
		edit: () => Promise<void>,
		revalidate: () => void,
		multilineOnly = false,
	) {
		const multiline =
			"textarea:focus,[contenteditable]:not([contenteditable=false]):focus";
		const selector = multilineOnly ? multiline : "input:focus," + multiline;
		for (const frame of page.frames()) {
			const fields = await frame.locator(selector).elementHandles();
			for (const field of fields) {
				try {
					if (!(await field.evaluate((node) => node.ownerDocument.hasFocus())))
						continue;
					const origins = privateOrigins.get(page) ?? new Set<string>();
					origins.add(new URL(page.url()).origin);
					privateOrigins.set(page, origins);
					const remember = async () => {
						const value = await field
							.evaluate((node) => {
								const text =
									typeof node.value === "string" ? node.value : node.innerText;
								return text.length <= 4096 ? text : null;
							})
							.catch(() => null);
						if (
							value === null ||
							(value && !privateInputs.has(value) && privateInputs.size >= 128)
						)
							suppressObservation = true;
						else if (value) privateInputs.add(value);
					};
					await remember();
					revalidate();
					try {
						await edit();
					} finally {
						await remember();
					}
					return;
				} finally {
					await field.dispose();
				}
			}
		}
		revalidate();
		await edit();
	}

	async function operate(
		page: Page,
		revision: () => number,
		input: BrowserHandoffPageInputV1,
		revalidate: () => void,
		timeout: number,
	): Promise<BrowserHandoffPageViewV1> {
		const command = BrowserHandoffPageInputV1Schema.parse(input);
		revalidate();
		if (busy) throw new Error("BROWSER_HANDOFF_BUSY");
		busy = true;
		try {
			if (
				command.kind !== "view" &&
				(!frame ||
					command.frameId !== frame.id ||
					frame.page !== page ||
					revision() !== frame.revision)
			)
				throw new Error("BROWSER_HANDOFF_FRAME_STALE");
			const previous = frame;
			frame = undefined;
			keys ??= createKeys();
			const { publicKey, privateKey } = await keys;
			revalidate();
			if (command.kind === "click") {
				if (
					!previous ||
					command.x >= previous.width ||
					command.y >= previous.height
				)
					throw new Error("BROWSER_HANDOFF_FRAME_STALE");
				await page.mouse.click(command.x, command.y);
			} else if (command.kind === "key") {
				const press = () => page.keyboard.press(command.key);
				if (["Backspace", "Space", "Enter"].includes(command.key))
					await editField(page, press, revalidate, command.key === "Enter");
				else await press();
			} else if (command.kind === "input") {
				const plain = privateDecrypt(
					{
						key: privateKey,
						oaepHash: "sha256",
						oaepLabel: Buffer.from(command.frameId),
					},
					Buffer.from(command.sealedText, "base64"),
				);
				try {
					const value = plain.toString("utf8");
					if (
						!value ||
						plain.length > 190 ||
						value.includes("\u0000") ||
						privateInputs.size >= 128
					)
						throw new Error("BROWSER_HANDOFF_INPUT_INVALID");
					privateInputs.add(value);
					const origins = privateOrigins.get(page) ?? new Set<string>();
					origins.add(new URL(page.url()).origin);
					privateOrigins.set(page, origins);
					await editField(
						page,
						() => page.keyboard.insertText(value),
						revalidate,
					);
				} finally {
					plain.fill(0);
				}
			}
			revalidate();
			const size = page.viewportSize();
			if (!size) throw new Error("BROWSER_HANDOFF_VIEW_UNAVAILABLE");
			const captured = revision();
			const jpeg = await readViewportFrame(page, timeout);
			revalidate();
			if (revision() !== captured || jpeg.length > 2_000_000)
				throw new Error("BROWSER_HANDOFF_FRAME_STALE");
			frame = { id: randomUUID(), page, revision: captured, ...size };
			return {
				frameId: frame.id,
				...size,
				jpeg,
				inputKey: publicKey
					.export({ type: "spki", format: "der" })
					.toString("base64"),
			};
		} finally {
			busy = false;
		}
	}
	return {
		operate,
		redact,
		assertFileExportAllowed(page: Page) {
			if (privateOrigins.get(page)?.has(new URL(page.url()).origin))
				throw new Error("BROWSER_HANDOFF_PRIVATE_PAGE");
		},
		clearFrame() {
			frame = undefined;
			keys = undefined;
		},
		close() {
			frame = undefined;
			keys = undefined;
			privateInputs.clear();
		},
	};
}
