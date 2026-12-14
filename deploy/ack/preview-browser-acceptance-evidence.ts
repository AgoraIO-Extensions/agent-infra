import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { request } from "node:https";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { labelsSatisfySelectorV1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { browserSiteName, ownedBrowserSiteObject, validateBrowserSiteIngress, type BrowserSiteProjection } from "./preview-browser-acceptance-site.ts";
import { reviewOperatorAccess, verifyOperatorIdentity } from "./preview-browser-operator-access.ts";
import { isReservedBrowserOperator } from "./preview-browser-operator.ts";
import { previewNamespace, previewSlot } from "./preview-slot.ts";

const invalid = "PREVIEW_BROWSER_SITE_UNVERIFIED";
const podName = browserSiteName + "-0";
const maxLog = 1024 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
type Kube = (args: string[], input?: string) => string;
type Binding = BrowserSiteProjection["binding"] & { revision: number };
export type BrowserSiteEvidence = {
	binding: Binding; podUid: string; instance: string; expiresAt: string; runs: BrowserSiteProjection["runs"]; operatorUser?: string;
};

function verifyBrowserIsolation(site: BrowserSiteProjection, labels: Record<string, string>, kube: Kube) {
	const namespace = site.binding.namespace;
	const read = (kind: string, name: string) => JSON.parse(kube(["get", kind, name, "-n", namespace, "-o", "json"]));
	const policy = read("networkpolicy", browserSiteName);
	const uid = ownedBrowserSiteObject(policy, browserSiteName, namespace, site.binding.namespaceUid);
	assert(isDeepStrictEqual({ ...policy.spec, egress: policy.spec?.egress ?? [] }, {
		podSelector: { matchLabels: { "app.kubernetes.io/name": browserSiteName } },
		policyTypes: ["Ingress", "Egress"],
		ingress: [{
			from: [{
				namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": site.controllerNamespace } },
				podSelector: { matchLabels: { "app.kubernetes.io/name": "ingress-nginx" } },
			}],
			ports: [{ port: 8080, protocol: "TCP" }],
		}],
		egress: [],
	}), invalid);
	const list = JSON.parse(kube(["get", "networkpolicy", "-n", namespace, "-o", "json"])).items;
	assert(Array.isArray(list) && list.some(item => item.metadata?.uid === uid) && list.every(item =>
		item.metadata?.namespace === namespace &&
		(item.metadata.uid === uid || !labelsSatisfySelectorV1(labels, item.spec?.podSelector) ||
			(!item.spec?.ingress?.length && !item.spec?.egress?.length))), invalid);
	return uid;
}

function installedPod(binding: Binding, kube: Kube) {
	const { namespace, namespaceUid, image } = binding;
	const ns = JSON.parse(kube(["get", "namespace", namespace, "-o", "json"])).metadata;
	const read = (kind: string, name: string) => JSON.parse(kube(["get", kind, name, "-n", namespace, "-o", "json"]));
	const owner = read("statefulset", browserSiteName);
	ownedBrowserSiteObject(owner, browserSiteName, namespace, namespaceUid);
	const pod = read("pod", podName);
	const [container] = pod.spec?.containers ?? [];
	const [status] = pod.status?.containerStatuses ?? [];
	const digest = image.split("@")[1];
	const realImage = status?.imageID?.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "");
	assert(ns?.name === namespace && ns.uid === namespaceUid && !ns.deletionTimestamp && ns.labels?.["agent-infra.agora.io/environment"] === binding.slot &&
		owner.metadata?.namespace === namespace && owner.metadata.name === browserSiteName && owner.metadata.uid && !owner.metadata.deletionTimestamp &&
		owner.spec?.replicas === 1 && owner.status?.readyReplicas === 1 && owner.status.observedGeneration === owner.metadata.generation &&
		pod.metadata?.namespace === namespace && pod.metadata.name === podName && pod.metadata.uid && !pod.metadata.deletionTimestamp &&
		pod.metadata.labels?.["app.kubernetes.io/name"] === browserSiteName &&
		pod.metadata.ownerReferences?.length === 1 && pod.metadata.ownerReferences[0].kind === "StatefulSet" &&
		pod.metadata.ownerReferences[0].name === browserSiteName && pod.metadata.ownerReferences[0].uid === owner.metadata.uid &&
		pod.spec.automountServiceAccountToken === false && !pod.spec.initContainers?.length && pod.spec.containers.length === 1 &&
		container.name === "site" && container.image === image && !container.args?.length && !container.envFrom?.length &&
		container.securityContext?.readOnlyRootFilesystem === true && container.securityContext.allowPrivilegeEscalation === false &&
		isDeepStrictEqual(container.securityContext.capabilities?.drop, ["ALL"]) && pod.spec.enableServiceLinks === false &&
		container.env?.length === 1 && container.env[0].name === "BROWSER_FIXTURE_POD_UID" &&
		isDeepStrictEqual(container.env[0].valueFrom?.fieldRef, { fieldPath: "metadata.uid", ...(container.env[0].valueFrom?.fieldRef?.apiVersion === "v1" ? { apiVersion: "v1" } : {}) }) && isDeepStrictEqual(container.command, ["node", "/fixture/deploy/ack/preview-browser-acceptance-runtime.ts"]) &&
		isDeepStrictEqual(container.volumeMounts, [{ name: "program", mountPath: "/fixture", readOnly: true }]) &&
		pod.spec.volumes?.length === 1 && pod.spec.volumes[0].name === "program" && pod.spec.volumes[0].configMap?.name &&
		pod.spec.volumes[0].configMap.defaultMode === 292 && !pod.spec.volumes[0].configMap.optional &&
		isDeepStrictEqual(pod.spec.volumes[0].configMap.items, [
			{ key: "package.json", path: "package.json" },
			{ key: "config.json", path: "config.json" },
			{ key: "runtime", path: "deploy/ack/preview-browser-acceptance-runtime.ts" },
			{ key: "handler", path: "tests/local-real-e2e/browser-acceptance-test-site.ts" },
			{ key: "upload", path: "tests/local-real-e2e/browser-acceptance-test-site-upload.ts" },
		]) &&
		pod.status.containerStatuses.length === 1 && status.name === "site" && status.containerID && status.ready === true && status.restartCount === 0 &&
		(realImage === image || realImage === digest), invalid);
	return { uid: pod.metadata.uid as string, containerId: status.containerID as string, projection: pod.spec.volumes[0].configMap.name as string, labels: pod.metadata.labels as Record<string, string> };
}

function validReceipt(value: any, runs: BrowserSiteEvidence["runs"]) {
	if (!value || !runs.some(run => run.id === value.runId)) return false;
	const fields = (required: string[], optional: string[] = []) => required.every(key => Object.hasOwn(value, key)) &&
		Object.keys(value).every(key => ["runId", "event", ...required, ...optional].includes(key));
	const number = (count: unknown, max = 1024) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= max;
	const hash = (data: unknown) => typeof data === "string" && /^[a-f0-9]{64}$/u.test(data);
	const marker = (data: unknown) => typeof data === "string" && uuid.test(data);
	const prefix = "/runs/" + value.runId;
	const result = (base: string) => typeof value.resultPath === "string" && value.resultPath.startsWith(base) && marker(value.resultPath.slice(base.length));
	const etag = () => typeof value.etag === "string" && /^"[a-f0-9]{64}"$/u.test(value.etag);
	switch (value.event) {
		case "click": return fields(["clickCount", "valueSha256"]) && number(value.clickCount) && hash(value.valueSha256);
		case "files-opened": return fields(["marker"]) && marker(value.marker);
		case "handoff-opened": return fields(["pageMarker"]) && marker(value.pageMarker);
		case "handoff-completed": return fields(["pageMarker", "completionMarker"]) && marker(value.pageMarker) && marker(value.completionMarker);
		case "download": return fields(["marker", "bytes", "sha256", "resultPath"]) && marker(value.marker) && number(value.bytes, 16384) &&
			hash(value.sha256) && value.resultPath === prefix + "/files/download";
		case "upload": return fields(["marker", "bytes", "sha256", "resultPath", "etag"]) && marker(value.marker) && number(value.bytes, 16384) &&
			hash(value.sha256) && etag() && result(prefix + "/files/uploads/");
		case "submission": return fields(["action", "status", "postAttempts", "readAttempts"], ["conditional", "resultPath", "sha256", "etag"]) &&
			["opened", "post", "read"].includes(value.action) && [200, 201, 400, 409, 412, 503].includes(value.status) &&
			number(value.postAttempts) && number(value.readAttempts) && (value.conditional === undefined || typeof value.conditional === "boolean") &&
			(value.resultPath === undefined ? value.sha256 === undefined && value.etag === undefined :
				result(prefix + "/form/results/") && hash(value.sha256) && value.etag === `"${value.sha256}"`);
		default: return false;
	}
}

function readEvidence(target: Pick<BrowserSiteEvidence, "binding" | "expiresAt" | "runs"> & Partial<Pick<BrowserSiteEvidence, "podUid" | "instance">>, kube: Kube) {
	const { binding, expiresAt, runs } = target;
	assert(Date.parse(expiresAt) > Date.now(), invalid);
	const before = installedPod(binding, kube);
	if (target.podUid) assert(target.podUid === before.uid, invalid);
	const raw = kube(["logs", podName, "-n", binding.namespace, "-c", "site", "--limit-bytes=" + (maxLog + 1)]);
	assert(raw.length > 0 && Buffer.byteLength(raw) <= maxLog, invalid);
	const rows = raw.trimEnd().split("\n").map(line => JSON.parse(line));
	const instance = rows[0]?.instance;
	assert(typeof instance === "string" && uuid.test(instance) && (!target.instance || instance === target.instance) &&
		rows.length <= 1025 && rows.every((row, index) => row.sequence === index && row.instance === instance && row.podUid === before.uid &&
			isDeepStrictEqual(row.binding, binding) && Object.keys(row).every(key => ["binding", "podUid", "instance", "sequence", "receipt"].includes(key)) &&
			(index === 0 ? row.receipt === undefined : validReceipt(row.receipt, runs))) &&
		isDeepStrictEqual(before, installedPod(binding, kube)), invalid);
	return { rows, instance, pod: before };
}

export function probeBrowserSiteHttps(host: string, path: string, port = 443): Promise<{ code: number | undefined; instance: string | string[] | undefined; body: string }> {
	return new Promise((resolve, reject) => {
		const req = request({ hostname: host, servername: host, path, method: "GET", port, rejectUnauthorized: true, timeout: 5000 }, response => {
			const chunks: Buffer[] = [];
			let bytes = 0;
			response.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > 32 * 1024) response.destroy(new Error(invalid));
				else chunks.push(chunk);
			});
			response.on("error", reject);
			response.on("end", () => resolve({ code: response.statusCode, instance: response.headers["x-browser-acceptance-instance"], body: Buffer.concat(chunks).toString("utf8") }));
		});
		req.on("error", reject);
		req.on("timeout", () => req.destroy(new Error(invalid)));
		req.end();
	});
}

export async function verifyPreviewBrowserSite(site: BrowserSiteProjection, revision: number, kube: Kube, probe = probeBrowserSiteHttps): Promise<BrowserSiteEvidence> {
	const binding = { ...site.binding, revision };
	const read = (kind: string, name: string) => JSON.parse(kube(["get", kind, name, "-n", binding.namespace, "-o", "json"]));
	const ingress = read("ingress", browserSiteName);
	const ingressUid = ownedBrowserSiteObject(ingress, browserSiteName, binding.namespace, binding.namespaceUid);
	validateBrowserSiteIngress(site, ingress, true);
	const service = read("service", browserSiteName);
	ownedBrowserSiteObject(service, browserSiteName, binding.namespace, binding.namespaceUid);
	assert(service.metadata?.name === browserSiteName && service.metadata.namespace === binding.namespace && service.spec?.type === "ClusterIP" &&
		isDeepStrictEqual(service.spec.selector, { "app.kubernetes.io/name": browserSiteName }) && service.spec.ports?.length === 1 &&
		service.spec.ports[0].port === 8080 && service.spec.ports[0].targetPort === "http", invalid);
	const evidence = { binding, runs: site.runs, expiresAt: site.expiresAt };
	const installed = readEvidence(evidence, kube);
	const isolationUid = verifyBrowserIsolation(site, installed.pod.labels, kube);
	const reader = browserSiteName + "-reader";
	const role = read("role", reader);
	const grant = read("rolebinding", reader);
	ownedBrowserSiteObject(role, reader, binding.namespace, binding.namespaceUid);
	ownedBrowserSiteObject(grant, reader, binding.namespace, binding.namespaceUid);
	const group = "rbac.authorization.k8s.io";
	assert(isDeepStrictEqual(role.rules, [
		{ apiGroups: [""], resources: ["pods", "pods/log"], resourceNames: [podName], verbs: ["get"] },
		{ apiGroups: ["apps"], resources: ["statefulsets"], resourceNames: [browserSiteName], verbs: ["get"] },
		{ apiGroups: [""], resources: ["secrets"], resourceNames: ["preview-slot-status"], verbs: ["get"] },
	]) && isDeepStrictEqual(grant.roleRef, { apiGroup: group, kind: "Role", name: reader }) &&
		isDeepStrictEqual(grant.subjects, [{ apiGroup: group, kind: "User", name: site.operatorUser }]), invalid);
	const endpoints = read("endpoints", browserSiteName);
	const subset = endpoints.subsets?.[0];
	const address = subset?.addresses?.[0];
	assert(endpoints.metadata?.name === browserSiteName && endpoints.metadata.namespace === binding.namespace &&
		endpoints.subsets?.length === 1 && subset.addresses?.length === 1 && !subset.notReadyAddresses?.length &&
		address?.targetRef?.name === podName && address.targetRef.namespace === binding.namespace && address.targetRef.uid === installed.pod.uid &&
		subset.ports?.length === 1 && subset.ports[0].port === 8080 && subset.ports[0].protocol === "TCP", invalid);
	const program = read("configmap", installed.pod.projection);
	ownedBrowserSiteObject(program, installed.pod.projection, binding.namespace, binding.namespaceUid);
	assert(program.metadata?.name === installed.pod.projection && program.metadata.namespace === binding.namespace && program.immutable === true &&
		isDeepStrictEqual(program.binaryData, site.files) && program.data?.["package.json"] === '{"type":"module"}' &&
		isDeepStrictEqual(JSON.parse(program.data["config.json"]), evidence), invalid);
	for (let attempts = 0; attempts < 12; attempts++) {
		const cert = read("certificate", browserSiteName);
		ownedBrowserSiteObject(cert, browserSiteName, binding.namespace, binding.namespaceUid);
		assert(cert.metadata?.namespace === binding.namespace && cert.metadata.name === browserSiteName && !cert.metadata.deletionTimestamp &&
			cert.spec.secretName === browserSiteName + "-tls" && isDeepStrictEqual(cert.spec.dnsNames, [site.host]) &&
			cert.spec.issuerRef?.kind === "ClusterIssuer" && cert.spec.issuerRef?.name === site.issuer, invalid);
		if (cert.status?.conditions?.some((entry: any) => entry.type === "Ready" && entry.status === "True" && entry.observedGeneration === cert.metadata.generation)) break;
		if (attempts === 11) throw new Error(invalid);
		await delay(5000);
	}
	for (const run of site.runs) {
		const page = await probe(site.host, "/runs/" + run.id);
		assert(page.code === 200 && page.instance === installed.instance && page.body.includes("<title>Browser acceptance</title>"), invalid);
	}
	const denied = await probe(site.host, "/runs/not-registered");
	assert(denied.code === 404 && denied.instance === undefined, invalid);
	const finalRoute = read("ingress", browserSiteName);
	assert(ownedBrowserSiteObject(finalRoute, browserSiteName, binding.namespace, binding.namespaceUid) === ingressUid, invalid);
	validateBrowserSiteIngress(site, finalRoute, true);
	assert(isolationUid === verifyBrowserIsolation(site, installed.pod.labels, kube) &&
		isDeepStrictEqual(installed.pod, installedPod(binding, kube)), invalid);
	return { ...evidence, podUid: installed.pod.uid, instance: installed.instance,
		...(isReservedBrowserOperator(site.operatorUser) && { operatorUser: site.operatorUser }) };
}

export function readPreviewBrowserEvidence(selected: string, kube: Kube) {
	assert(typeof selected === "string" && selected.length > 0, invalid);
	const slot = previewSlot(selected);
	const namespace = previewNamespace(slot);
	const marker = () => JSON.parse(kube(["get", "secret", "preview-slot-status", "-n", namespace, "-o", "json"]));
	const object = marker();
	const field = (key: string) => Buffer.from(object.data?.[key] ?? "", "base64").toString("utf8");
	assert(object.metadata?.name === "preview-slot-status" && object.metadata.namespace === namespace && object.metadata.resourceVersion &&
		!object.metadata.deletionTimestamp && field("state") === "deployed", invalid);
	const proof: BrowserSiteEvidence = JSON.parse(field("browserSite"));
	assert(proof.binding.slot === slot && proof.binding.namespace === namespace && proof.binding.revision === Number(field("revision")) &&
		proof.binding.sourceSha === field("sourceSha") && proof.instance && proof.podUid, invalid);
	if (proof.operatorUser !== undefined) {
		assert(isReservedBrowserOperator(proof.operatorUser), invalid);
		verifyOperatorIdentity(kube, proof.operatorUser);
		reviewOperatorAccess(kube, slot, "deployed");
		assert(kube(["get", "namespace", namespace, "-o", "jsonpath={.metadata.uid}"]).trim() === proof.binding.namespaceUid, invalid);
	}
	const { rows } = readEvidence(proof, kube);
	assert(isDeepStrictEqual(object.metadata, marker().metadata), invalid);
	return rows;
}

if (import.meta.main) {
	try {
		const [slot, kubeconfig, output] = process.argv.slice(2);
		assert(process.argv.length === 5 && slot && kubeconfig && isAbsolute(kubeconfig) && output && isAbsolute(output), invalid);
		const kube: Kube = (args, input) => execFileSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=15s", ...args], {
			input, encoding: "utf8", maxBuffer: maxLog + 64 * 1024, timeout: 20_000, stdio: ["pipe", "pipe", "pipe"],
		});
		const rows = readPreviewBrowserEvidence(slot, kube);
		writeFileSync(output, rows.map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
	} catch {
		console.error(invalid);
		process.exitCode = 1;
	}
}
