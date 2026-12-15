import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { renderProductionImageMarkers } from "./production-image-markers.ts";
import { deriveImageBindings, releaseImageDigests } from "./release-image-bindings.ts";

type Modules = { api: Uint8Array; worker: Uint8Array };
type HelmInputs = {
	executable: string;
	chart: string;
	release: string;
	namespace: string;
	kubeVersion: string;
	apiVersions?: readonly string[];
	valuesFiles: readonly string[];
};
type ComparisonInputs = {
	historical: Modules & { manifest: Uint8Array };
	adoptedBindings: Uint8Array;
	releaseManifests: Parameters<typeof releaseImageDigests>[0];
	templates: Modules;
	helm: HelmInputs;
};

function renderModule(
	role: keyof Modules,
	bytes: Uint8Array,
	pins: Parameters<typeof renderProductionImageMarkers>[2],
): Buffer {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error("PRODUCTION_RENDER_TEMPLATE_INVALID");
	}
	if (!text.includes("@@IMAGE_")) throw new Error("PRODUCTION_RENDER_TEMPLATE_INVALID");
	return Buffer.from(renderProductionImageMarkers(text, role, pins));
}

function renderManifest(helm: HelmInputs, modules: { api: Buffer; worker: Buffer }): Buffer {
	const moduleValues = {
		configuration: {
			api: { "configuration.mjs": modules.api.toString("base64") },
			worker: { "configuration.mjs": modules.worker.toString("base64") },
		},
	};
	const args = [
		"template",
		"--dry-run=client",
		"--namespace", helm.namespace,
		"--kube-version", helm.kubeVersion,
		...(helm.apiVersions ?? []).flatMap((version) => ["--api-versions", version]),
		...helm.valuesFiles.flatMap((file) => ["--values", resolve(file)]),
		"--values", "-",
		"--", helm.release, resolve(helm.chart),
	];
	const result = spawnSync(helm.executable, args, {
		input: JSON.stringify(moduleValues),
		stdio: ["pipe", "pipe", "ignore"],
		maxBuffer: 64 * 1024 * 1024,
		timeout: 60_000,
	});
	if (result.error || result.status !== 0 || !result.stdout?.length) {
		throw new Error("PRODUCTION_RENDER_HELM_FAILED");
	}
	return result.stdout;
}

function compareBytes(candidate: Buffer, historical: Uint8Array): "same" | "different" {
	return candidate.equals(historical) ? "same" : "different";
}

/**
 * Compare the original hand-written rendering and the release-derived path offline.
 * The protected caller captures both modules before Helm and the complete Helm stdout
 * from the historical renderer. Pass the same frozen Helm binary, chart, release,
 * namespace, capabilities and ordered local values layers. Omit the two configuration.mjs
 * entries from those layers so this function can add the derived modules through stdin.
 * Supply the original API/Worker templates after shared substitutions with their image
 * markers intact, the prior revision's adopted bindings and the target release's manifests.
 */
export function compareProductionRendering({
	historical,
	adoptedBindings,
	releaseManifests,
	templates,
	helm,
}: ComparisonInputs) {
	const { bytes } = deriveImageBindings(adoptedBindings, releaseImageDigests(releaseManifests));
	const pins = JSON.parse(bytes.toString());
	const api = renderModule("api", templates.api, pins);
	const worker = renderModule("worker", templates.worker, pins);
	const manifest = renderManifest(helm, { api, worker });
	return {
		api: compareBytes(api, historical.api),
		worker: compareBytes(worker, historical.worker),
		manifest: compareBytes(manifest, historical.manifest),
	};
}
