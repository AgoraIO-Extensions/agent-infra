import { renderProductionImageMarkers } from "./production-image-markers.ts";

export type ProductionConfigurationTemplates = {
	api: Uint8Array;
	worker: Uint8Array;
};

type ImagePins = Parameters<typeof renderProductionImageMarkers>[2];

function renderModule(role: keyof ProductionConfigurationTemplates, bytes: Uint8Array, pins: ImagePins): string {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error("PRODUCTION_RENDER_TEMPLATE_INVALID");
	}
	if (!text.includes("@@IMAGE_")) throw new Error("PRODUCTION_RENDER_TEMPLATE_INVALID");
	const rows = pins.bindings?.[role];
	if (!Array.isArray(rows) || rows.some((row) =>
		typeof row !== "object" || row === null || Array.isArray(row) ||
		typeof row.templateId !== "string" ||
		typeof row.imageDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(row.imageDigest))) {
		throw new Error("IMAGE_TEMPLATE_BINDINGS_INVALID");
	}
	return Buffer.from(renderProductionImageMarkers(text, role, pins)).toString("base64");
}

/** Render only the two Helm entries from templates and the caller's selected release binding. */
export function renderProductionConfiguration(templates: ProductionConfigurationTemplates, selectedBindings: Uint8Array) {
	let pins: ImagePins;
	try {
		const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(selectedBindings));
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
		pins = value;
	} catch {
		throw new Error("PRODUCTION_RENDER_SELECTED_BINDINGS_INVALID");
	}
	return {
		configuration: {
			api: { "configuration.mjs": renderModule("api", templates.api, pins) },
			worker: { "configuration.mjs": renderModule("worker", templates.worker, pins) },
		},
	};
}
