import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadPreviewLane, type PreviewInstallationSlot } from "./preview-installation.ts";
import { readPreviewInput } from "./preview-render-values.ts";
import { previewSlot } from "./preview-slot.ts";

export const browserSiteName = "browser-acceptance-site";
const invalid = "PREVIEW_BROWSER_SITE_INVALID";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const templates = ["claude", "opencode", "codex", "pi"];
const maxLifetime = 8 * 60 * 60 * 1000;

type Run = { template: string; id: string; readDelayMs: number };
type Registration = {
	origin: string;
	accessRule: string;
	controllerNamespace: string;
	issuer: string;
	sandboxCidrs: string[];
	operatorCidrs: string[];
	operatorUser: string;
};

function keys(value: any, required: string[], optional: string[] = []) {
	return value && typeof value === "object" && !Array.isArray(value) &&
		required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function isLabel(value: unknown): value is string {
	return typeof value === "string" && label.test(value);
}

function sourceRanges(values: unknown): values is string[] {
	return Array.isArray(values) && values.length > 0 && values.length <= 8 && new Set(values).size === values.length &&
		values.every(value => {
			if (typeof value !== "string") return false;
			const [address, width, extra] = value.split("/");
			if (!address || !width || extra !== undefined || !/^[1-9]\d{0,2}$/u.test(width)) return false;
			const version = isIP(address);
			return version === 4 ? Number(width) >= 24 && Number(width) <= 32 : version === 6 && Number(width) >= 64 && Number(width) <= 128;
		});
}

export function parsePreviewBrowserSite(selected: ReturnType<typeof previewSlot>, config: any, lane: any, platform: any, now = Date.now()) {
	assert(lane?.environment === selected && lane.namespace === "agent-infra-preview-" + selected &&
		typeof lane.cluster?.kubeSystemUid === "string" && lane.cluster.kubeSystemUid, invalid);
	const registration: Registration = lane.browserAcceptanceSite;
	assert(keys(config, ["schemaVersion", "slot", "origin", "accessRule", "expiresAt", "runs"], ["namespaceUid"]) &&
		config.schemaVersion === 1 && config.slot === selected &&
		keys(registration, ["origin", "accessRule", "controllerNamespace", "issuer", "sandboxCidrs", "operatorCidrs", "operatorUser"]) &&
		registration.origin === config.origin && isLabel(registration.accessRule) && registration.accessRule === config.accessRule &&
		isLabel(registration.issuer) && isLabel(registration.controllerNamespace) && registration.controllerNamespace !== lane.namespace &&
		sourceRanges(registration.sandboxCidrs) && sourceRanges(registration.operatorCidrs) &&
		typeof registration.operatorUser === "string" && /^[A-Za-z0-9][A-Za-z0-9@:+_.-]{1,159}$/u.test(registration.operatorUser) &&
		!registration.operatorUser.startsWith("system:"), invalid);
	const host = typeof config.origin === "string" && config.origin.startsWith("https://") ? config.origin.slice(8) : "";
	const labels = host.split(".");
	assert(host.length <= 253 && labels.length >= 2 && labels.every(isLabel) && !isIP(host) &&
		Array.isArray(lane.productionHosts) && !lane.productionHosts.includes(host) && platform.publicOrigin !== config.origin &&
		platform.ingress?.tlsSecret !== browserSiteName + "-tls", invalid);
	const expiresAt = Date.parse(config.expiresAt);
	assert(typeof config.expiresAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(config.expiresAt) &&
		expiresAt > now && expiresAt <= now + maxLifetime &&
		(config.namespaceUid === undefined || (typeof config.namespaceUid === "string" && uuid.test(config.namespaceUid))), invalid);
	const runs: Run[] = config.runs;
	assert(Array.isArray(runs) && runs.length >= 2 && runs.length <= 4 && runs.every(run =>
		keys(run, ["template", "id", "readDelayMs"]) && templates.includes(run.template) && typeof run.id === "string" && uuid.test(run.id) &&
		Number.isSafeInteger(run.readDelayMs) && run.readDelayMs >= 0 && run.readDelayMs <= 30_000) &&
		new Set(runs.map(run => run.id)).size === runs.length && new Set(runs.map(run => run.template)).size === runs.length &&
		runs.some(run => run.template === "claude") && runs.some(run => run.template === "opencode"), invalid);
	return { slot: selected, clusterUid: lane.cluster.kubeSystemUid as string, namespace: lane.namespace as string, namespaceUid: config.namespaceUid as string | undefined, host, origin: registration.origin, expiresAt: config.expiresAt as string, runs,
		registration, issuer: registration.issuer, controllerNamespace: registration.controllerNamespace, accessCidrs: [...new Set([...registration.sandboxCidrs, ...registration.operatorCidrs])] };
}

export async function readPreviewBrowserSite(slot: PreviewInstallationSlot, liveUid: () => string | undefined, now = Date.now()) {
	const selected = previewSlot(slot.id);
	const base = join(realpathSync(slot.laneRoot), "environments", selected);
	const filename = "browser-acceptance-site.json";
	if (!lstatSync(join(base, filename), { throwIfNoEntry: false })) return;
	const parse = async (file: string) => JSON.parse((await readPreviewInput(base, file)).toString("utf8"));
	const site = parsePreviewBrowserSite(selected, await parse(filename), loadPreviewLane(slot), await parse("certificate.json"), now);
	assert(site.namespaceUid === undefined || site.namespaceUid === liveUid(), invalid);
	return site;
}

export type PreviewBrowserSite = NonNullable<Awaited<ReturnType<typeof readPreviewBrowserSite>>>;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const browserSiteControlNamespace = "agent-infra-preview-control";
const hexSha = /^[a-f0-9]{40}$/u;
const projectedPaths = {
	runtime: "deploy/ack/preview-browser-acceptance-runtime.ts",
	handler: "tests/local-real-e2e/browser-acceptance-test-site.ts",
	upload: "tests/local-real-e2e/browser-acceptance-test-site-upload.ts",
};

type Kube = (args: string[]) => string;

export function browserSiteAdmissionName(host: string) {
	return "browser-acceptance-" + digest(host).slice(0, 40);
}

export function verifyBrowserSiteAdmission(site: PreviewBrowserSite, namespaceUid: string | undefined, kube: Kube) {
	const name = browserSiteAdmissionName(site.host);
	const object = JSON.parse(kube(["get", "configmap", name, "-n", browserSiteControlNamespace, "-o", "json"]));
	const meta = object.metadata;
	assert(object.apiVersion === "v1" && object.kind === "ConfigMap" && meta?.name === name && meta.namespace === browserSiteControlNamespace &&
		meta.uid && !meta.deletionTimestamp && object.immutable === true && keys(object.data, ["registration.json"]) && !object.binaryData, invalid);
	const admission = JSON.parse(object.data["registration.json"]);
	const { namespaceUid: pinned, ...bound } = admission;
	assert((site.namespaceUid === undefined || site.namespaceUid === namespaceUid) &&
		(pinned === undefined || (typeof pinned === "string" && uuid.test(pinned) && pinned === namespaceUid)) &&
		isDeepStrictEqual(bound, { schemaVersion: 1, slot: site.slot, namespace: site.namespace, clusterUid: site.clusterUid, ...site.registration }), invalid);
	return (site.namespaceUid ?? pinned) as string | undefined;
}

export function precheckBrowserSite(site: PreviewBrowserSite, branch: string, replace: boolean, kube: Kube) {
	assert(kube(["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]).trim() === site.clusterUid, invalid);
	const raw = kube(["get", "namespace", site.namespace, "--ignore-not-found", "-o", "json"]).trim();
	const metadata = raw ? JSON.parse(raw).metadata : undefined;
	assert(!raw || (metadata?.name === site.namespace && uuid.test(metadata.uid) && !metadata.deletionTimestamp &&
		metadata.labels?.["agent-infra.agora.io/environment"] === site.slot), invalid);
	const requiredUid = verifyBrowserSiteAdmission(site, metadata?.uid, kube);
	if (requiredUid && replace) {
		assert(!metadata.annotations?.["agent-infra.agora.io/preview-replace-run"] &&
			metadata.annotations?.[`agent-infra.agora.io/${site.slot}-created-branch-sha256`] === digest(branch), invalid);
	}
	return requiredUid;
}

export function projectBrowserSite(site: PreviewBrowserSite, installed: { namespaceUid: string; executorSha: string; sourceSha: string; image: string }) {
	const { namespaceUid, executorSha, sourceSha, image } = installed;
	assert(uuid.test(namespaceUid) && (site.namespaceUid === undefined || site.namespaceUid === namespaceUid) && hexSha.test(executorSha) && hexSha.test(sourceSha) &&
		new RegExp(`/preview/${site.slot}/platform-api@sha256:[a-f0-9]{64}$`, "u").test(image), invalid);
	const files = Object.fromEntries(Object.entries(projectedPaths).map(([key, path]) => {
		const bytes = readFileSync(new URL(`../../${path}`, import.meta.url));
		assert(bytes.length > 0 && bytes.length <= 64 * 1024, invalid);
		return [key, bytes.toString("base64")];
	}));
	const programSha256 = digest(JSON.stringify(files));
	const { slot, namespace, host, issuer, controllerNamespace, accessCidrs, expiresAt, runs } = site;
	return { binding: { slot, namespace, namespaceUid, executorSha, sourceSha, image, programSha256 },
		host, issuer, controllerNamespace, operatorUser: site.registration.operatorUser, accessCidrs, expiresAt, runs, files };
}

export type BrowserSiteProjection = ReturnType<typeof projectBrowserSite>;

export function validateBrowserSiteIngress(site: BrowserSiteProjection, object: any, installed = false) {
	const { host, binding, runs, accessCidrs } = site;
	const annotations = {
		"nginx.ingress.kubernetes.io/ssl-redirect": "true",
		"nginx.ingress.kubernetes.io/force-ssl-redirect": "true",
		"nginx.ingress.kubernetes.io/whitelist-source-range": accessCidrs.join(","),
		"nginx.ingress.kubernetes.io/proxy-body-size": "32k",
		"nginx.ingress.kubernetes.io/proxy-read-timeout": "15",
		"nginx.ingress.kubernetes.io/proxy-next-upstream": "off",
		...(installed ? { "meta.helm.sh/release-name": "agent-infra", "meta.helm.sh/release-namespace": binding.namespace } : {}),
	};
	assert(object?.apiVersion === "networking.k8s.io/v1" && object.kind === "Ingress" &&
		object.metadata?.name === browserSiteName && object.metadata.namespace === binding.namespace && !object.metadata.deletionTimestamp &&
		isDeepStrictEqual(object.metadata.annotations, annotations) && isDeepStrictEqual(object.spec, {
			ingressClassName: "new-magic-nginx",
			tls: [{ hosts: [host], secretName: browserSiteName + "-tls" }],
			rules: [{ host, http: { paths: runs.map(({ id }) => ({ path: "/runs/" + id, pathType: "Prefix",
				backend: { service: { name: browserSiteName, port: { number: 8080 } } } })) } }],
		}), "PREVIEW_BROWSER_SITE_INGRESS_INVALID");
}
