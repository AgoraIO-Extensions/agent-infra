export type PreviewSlot = "p1" | "p2" | "p3" | "p4" | "p5";

export function isPreviewSlot(value: unknown): value is PreviewSlot {
	return value === "p1" || value === "p2" || value === "p3" || value === "p4" || value === "p5";
}

export function previewSlot(value: unknown = "p1"): PreviewSlot {
	if (isPreviewSlot(value)) return value;
	throw new Error("PREVIEW_SLOT_INVALID");
}

export function previewNamespace(slot: PreviewSlot) {
	return "agent-infra-preview-" + slot;
}

export function matchesInstalledPreviewSlot(value: unknown, slot: PreviewSlot) {
	return value === slot || (slot === "p1" && value === undefined);
}
