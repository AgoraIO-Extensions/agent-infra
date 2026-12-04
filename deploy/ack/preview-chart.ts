import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseAllDocuments, parseDocument } from "yaml";
import { browserSiteName, validateBrowserSiteIngress, type BrowserSiteProjection } from "./preview-browser-acceptance-site.ts";
import { privateBytes } from "./private-input.ts";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { renderPreviewValues } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";

type Render = {
	slot: PreviewInstallationSlot;
	release: Parameters<typeof renderPreviewValues>[1];
	chart: string;
	work: string;
	options?: Parameters<typeof renderPreviewValues>[3];
	provenance?: { previewSlot: object };
	browserSite?: BrowserSiteProjection;
	browserSiteRevision?: number;
	helm: (args: string[]) => string;
	kube: (args: string[]) => string;
};

export function previewChartDocuments(manifest: string, namespace: string) {
	const invalid = "PREVIEW_CHART_MANIFEST_INVALID";
	const seen = new Set<string>();
	const resources: Record<string, any>[] = [];
	for (const content of parseAllDocuments(manifest, { uniqueKeys: true, logLevel: "silent" })) {
		assert(content.errors.length === 0, invalid);
		const object = content.toJSON();
		if (object === null) continue;
		const meta = object.metadata;
		assert(typeof object.apiVersion === "string" && typeof object.kind === "string" && typeof meta?.name === "string" &&
			(meta.namespace === undefined || meta.namespace === namespace) && object.kind !== "Namespace", invalid);
		const key = [object.apiVersion, object.kind, meta.name].join("/");
		assert(!seen.has(key), invalid);
		seen.add(key);
		resources.push(object);
	}
	assert(resources.length > 0, invalid);
	return resources;
}

export async function renderPreviewChart({ slot, release, chart, work, options, provenance, browserSite, browserSiteRevision, helm, kube }: Render) {
	const selected = previewSlot(slot.id);
	const root = realpathSync(slot.laneRoot);
	const environment = join(root, "environments", selected);
	const files = [join(root, `values-${selected}.yaml`), join(root, `values-generic-chart-${selected}.yaml`), join(environment, "certificate.json")];
	const invalid = "PREVIEW_CHART_INPUT_INVALID";
	for (const file of files) assert(realpathSync(file) === file, invalid);
	for (const file of files.slice(0, 2)) {
		const document = parseDocument((await privateBytes(file)).toString("utf8"), { uniqueKeys: true, logLevel: "silent" });
		assert(!document.errors.length && document.contents, invalid);
	}
	const overlay = JSON.parse((await privateBytes(files[2]!)).toString("utf8"));
	const { namespace, release: name, productionHosts } = loadPreviewLane(slot);
	const { host, tlsSecret } = overlay.ingress ?? {};
	const hostError = "PREVIEW_CHART_HOST_INVALID";
	assert(typeof host === "string" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host) && overlay.publicOrigin === "https://" + host &&
		Array.isArray(productionHosts) && productionHosts.every(value => typeof value === "string") &&
		!productionHosts.includes(host) && !Object.hasOwn(overlay, "browserAcceptanceSite") && typeof tlsSecret === "string" && tlsSecret &&
		overlay.certificates?.length === 1 && overlay.certificates[0].secretName === tlsSecret &&
		overlay.certificates[0].dnsNames?.length === 1 && overlay.certificates[0].dnsNames[0] === host, hostError);
	const values = await renderPreviewValues(slot, release, chart, options);
	const render = mkdtempSync(join(work, "preview-render-"));
	const generated = join(render, "values.json");
	writeFileSync(generated, JSON.stringify({ ...values.values, browserAcceptanceSite: browserSite ?? null }), { flag: "wx", mode: 0o600 });
	const filesInOrder = [files[0]!, files[1]!, generated, files[2]!];
	if (provenance) {
		const path = join(render, "provenance.json");
		writeFileSync(path, JSON.stringify(provenance), { flag: "wx", mode: 0o600 });
		filesInOrder.push(path);
	}
	const kubeVersion = JSON.parse(kube(["version", "-o", "json"])).serverVersion?.gitVersion;
	assert(typeof kubeVersion === "string" && /^v\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._+-]+)?$/u.test(kubeVersion), "PREVIEW_CHART_SERVER_VERSION_INVALID");
	const valuesArgs = filesInOrder.flatMap(file => ["-f", file]);
	if (options?.pending) valuesArgs.push("--set-json", 'automaticTemplatePublication={"enabled":false}', "--set-json", "publicationAdminIngress=null");
	const args = ["-n", namespace, "--kube-version", kubeVersion, ...valuesArgs];
	if (browserSiteRevision !== undefined) {
		assert(browserSite && Number.isSafeInteger(browserSiteRevision) && browserSiteRevision > 0, invalid);
		args.push("--set", "browserAcceptanceSite.binding.revision=" + browserSiteRevision);
	}
	helm(["lint", chart, "--strict", ...args]);
	const manifest = helm(["template", name, chart, ...args]);
	const documents = previewChartDocuments(manifest, namespace);
	const ingresses = documents.filter(object => object.kind === "Ingress");
	const siteIngress = ingresses.find(object => object.metadata.name === browserSiteName);
	if (browserSite) {
		assert(browserSite.binding.namespace === namespace && browserSite.binding.slot === selected &&
			browserSite.host !== host && !productionHosts.includes(browserSite.host), hostError);
		validateBrowserSiteIngress(browserSite, siteIngress);
	} else assert(!siteIngress, hostError);
	const platformIngresses = ingresses.filter(object => object !== siteIngress);
	assert(platformIngresses.some(object => object.metadata.name === "agent-infra-web") && platformIngresses.every(({ spec }) =>
		spec.ingressClassName === "new-magic-nginx" && spec.rules?.length === 1 && spec.rules[0].host === host && spec.tls?.length === 1 &&
		spec.tls[0].secretName === tlsSecret && spec.tls[0].hosts?.length === 1 && spec.tls[0].hosts[0] === host), hostError);
	const manifestPath = join(render, "manifest.yaml");
	writeFileSync(manifestPath, manifest, { flag: "wx", mode: 0o600 });
	return { args, valuesArgs, values, documents, manifest, manifestPath, origin: overlay.publicOrigin as string };
}
