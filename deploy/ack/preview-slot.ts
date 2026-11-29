export type PreviewSlot = "p1" | "p2" | "p3" | "p4" | "p5";

export function previewSlot(value: unknown = "p1"): PreviewSlot {
	if (value === "p1" || value === "p2" || value === "p3" || value === "p4" || value === "p5") return value;
	throw new Error("PREVIEW_SLOT_INVALID");
}
