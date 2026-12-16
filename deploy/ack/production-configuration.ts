import { renderProductionImageMarkers } from "./production-image-markers.ts";

export type ProductionConfigurationTemplates = {
	api: Uint8Array;
	worker: Uint8Array;
};

type ImagePins = Parameters<typeof renderProductionImageMarkers>[2];
type Role = keyof ProductionConfigurationTemplates;
export type ReadProductionBindings = () => { bytes: Uint8Array } & (
	{ releaseScoped: true } | { releaseScoped: false; legacyRegistry?: ImagePins["registry"] }
);
export type ProductionInstallationTokens = Readonly<Record<string, string | undefined>>;

function templateText(bytes: Uint8Array): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error("PRODUCTION_RENDER_TEMPLATE_INVALID");
	}
}

function renderImageMarkers(role: Role, text: string, pins: ImagePins, releaseScoped: boolean) {
	const rows = pins.bindings?.[role];
	if (!Array.isArray(rows) || rows.some((row) =>
		typeof row !== "object" || row === null || Array.isArray(row) ||
		typeof row.templateId !== "string" ||
		typeof row.imageDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(row.imageDigest))) {
		throw new Error("IMAGE_TEMPLATE_BINDINGS_INVALID");
	}
	return renderProductionImageMarkers(text, role, pins, releaseScoped);
}

function parseSelectedBindings(bytes: Uint8Array): ImagePins {
	try {
		const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
		return value;
	} catch {
		throw new Error("PRODUCTION_RENDER_SELECTED_BINDINGS_INVALID");
	}
}

export function renderProductionInstallationTokens(text: string, tokens: ProductionInstallationTokens) {
	return text.replace(/@@(AGENT_INFRA_[A-Z_]+)@@/gu, (_, name: string) => {
		const token = tokens[name];
		if (!token) throw new Error("PRODUCTION_RENDER_INSTALLATION_TOKEN_UNAVAILABLE");
		return token;
	});
}

/** Render one original role module in the same order as the deployment renderer. */
export function renderProductionRoleConfiguration(role: Role, template: Uint8Array,
	readBindings: ReadProductionBindings, tokens: ProductionInstallationTokens): string {
	let text = templateText(template);
	if (text.includes("@@IMAGE_")) {
		const selected = readBindings();
		const pins = parseSelectedBindings(selected.bytes);
		if (selected.releaseScoped === false) pins.registry ??= selected.legacyRegistry;
		text = renderImageMarkers(role, text, pins, selected.releaseScoped !== false);
	}
	return Buffer.from(renderProductionInstallationTokens(text, tokens)).toString("base64");
}

/** Render only the two Helm entries from templates and the caller's selected release binding. */
export function renderProductionConfiguration(templates: ProductionConfigurationTemplates, selectedBindings: Uint8Array) {
	const pins = parseSelectedBindings(selectedBindings);
	const renderModule = (role: Role) => {
		const text = templateText(templates[role]);
		if (!text.includes("@@IMAGE_")) throw new Error("PRODUCTION_RENDER_TEMPLATE_INVALID");
		return Buffer.from(renderImageMarkers(role, text, pins, true)).toString("base64");
	};
	return {
		configuration: {
			api: { "configuration.mjs": renderModule("api") },
			worker: { "configuration.mjs": renderModule("worker") },
		},
	};
}
