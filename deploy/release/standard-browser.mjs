import { isPreviewSlot } from "../ack/preview-slot.ts";
import { sha256 } from "./image-manifest.mjs";

export function supportsStandardBrowser(template) {
	return ["pi", "claude", "opencode"].includes(template);
}

export function readBrowserDeclaration(input) {
	if (input === undefined || input === "") return undefined;
	if (typeof input !== "string") throw new Error("PREVIEW_BROWSER_DECLARATION_INVALID");
	let value;
	try {
		value = JSON.parse(input);
	} catch {
		throw new Error("PREVIEW_BROWSER_DECLARATION_INVALID");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("PREVIEW_BROWSER_DECLARATION_INVALID");
	return JSON.stringify(value);
}

export function previewBrowserBinding(input, slot) {
	const declaration = readBrowserDeclaration(input);
	if (declaration && !isPreviewSlot(slot)) throw new Error("PREVIEW_BROWSER_SLOT_INVALID");
	return declaration ? sha256(declaration) : undefined;
}

export function browserBuildArgs(declaration) {
	return declaration ? ["--build-arg", `STANDARD_BROWSER_FRAGMENT=,"browser":${declaration}`] : [];
}
