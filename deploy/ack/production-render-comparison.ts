import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { renderProductionConfiguration, type ProductionConfigurationTemplates } from "./production-configuration.ts";
import { deriveImageBindings, releaseImageDigests } from "./release-image-bindings.ts";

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
	historical: ProductionConfigurationTemplates & { manifest: Uint8Array };
	adoptedBindings: Uint8Array;
	releaseManifests: Parameters<typeof releaseImageDigests>[0];
	templates: ProductionConfigurationTemplates;
	helm: HelmInputs;
};

function renderManifest(helm: HelmInputs, moduleValues: ReturnType<typeof renderProductionConfiguration>): Buffer {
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
	const moduleValues = renderProductionConfiguration(templates, bytes);
	const { api, worker } = moduleValues.configuration;
	const manifest = renderManifest(helm, moduleValues);
	return {
		api: compareBytes(Buffer.from(api["configuration.mjs"], "base64"), historical.api),
		worker: compareBytes(Buffer.from(worker["configuration.mjs"], "base64"), historical.worker),
		manifest: compareBytes(manifest, historical.manifest),
	};
}
