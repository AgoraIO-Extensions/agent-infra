import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, sign, verify } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { browserOperatorKeyIdentity, readReservedBrowserOperatorKey } from "./preview-browser-operator.ts";
import { privateBytes, privateJson } from "./private-input.ts";
import { previewSamplingOrigin, previewSamplingRequestPath, probePreviewPlatformHealth, SourceProbeFailure, type SourceRequestWindow } from "./preview-source-probe.ts";
import { previewRun } from "./preview-status.ts";
import { previewNamespace, previewSlot } from "./preview-slot.ts";
import { isCompletedPreviewAttempt, readPreviewAttempt } from "./preview-slot-writer.ts";

type AddressFamily = 4 | 6;
type SamplePath =
	| { kind: "runner" | "outside"; family: AddressFamily }
	| { kind: "sandbox"; family: AddressFamily; template: string }
	| { kind: "operator"; family: AddressFamily; operator: string };

type Target = {
	run: string;
	attempt: string;
	origin: string;
	controllerPodUid: string;
};

type Sample = SamplePath & {
	token: string;
	run: string;
	attempt: string;
	origin: string;
	requestPath: string;
	issuedAt: string;
	expiresAt: string;
	address?: string;
};

type OperatorIdentity = { subject: string; user: string; publicKey: string };
type OperatorInitiation = {
	subject: string;
	user: string;
	token: string;
	run: string;
	attempt: string;
	origin: string;
	family: AddressFamily;
	address: string;
	requestPath: string;
	requestedAt: string;
	completedAt: string;
	response: "accepted" | "unknown";
	signature: string;
};
type Kube = (args: string[]) => string;
type RouteInput = { origin: string; namespace: string; ingressClass: string; tlsSecret: string };
type Route = {
	ingressUid: string;
	ingressVersion: string;
	serviceUid: string;
	serviceVersion: string;
	endpointsUid: string;
	endpointsVersion: string;
	upstream: string;
	addresses: string[];
};

const tokenPattern = /^[a-f0-9]{64}$/u;
const maxSampleAge = 15 * 60_000;
const maxLogBytes = 512 * 1024;
const logLeadInMs = 60_000;
const matchInvalid = "PREVIEW_SOURCE_LOG_MATCH_INVALID";
const routeInvalid = "PREVIEW_SOURCE_ROUTE_INVALID";

export function readPreviewSamplingRoute(kube: Kube, { origin, namespace, ingressClass, tlsSecret }: RouteInput): Route {
	const host = previewSamplingOrigin(origin).hostname;
	const serviceName = "agent-infra-web";
	const get = (kind: string, name: string) => JSON.parse(kube(["get", kind, name, "-n", namespace, "-o", "json"]));
	const identity = (object: any, name: string) => object?.metadata?.name === name && object.metadata.namespace === namespace &&
		object.metadata.uid && object.metadata.resourceVersion && !object.metadata.deletionTimestamp;
	const { items } = JSON.parse(kube(["get", "ingress", "-n", namespace, "-o", "json"]));
	assert(Array.isArray(items), routeInvalid);
	const ingress = items.find(item => item.metadata?.name === serviceName);
	const path = { path: "/", pathType: "Prefix", backend: { service: { name: serviceName, port: { number: 8080 } } } };
	assert(identity(ingress, serviceName) && ingress.spec?.ingressClassName === ingressClass && !ingress.spec.defaultBackend &&
		isDeepStrictEqual(ingress.spec.rules, [{ host, http: { paths: [path] } }]) &&
		isDeepStrictEqual(ingress.spec.tls, [{ hosts: [host], secretName: tlsSecret }]) &&
		ingress.metadata.annotations?.["meta.helm.sh/release-name"] === "agent-infra" &&
		ingress.metadata.annotations?.["meta.helm.sh/release-namespace"] === namespace &&
		Object.keys(ingress.metadata.annotations).every(key => !key.startsWith("nginx.ingress.kubernetes.io/") ||
			["backend-protocol", "proxy-read-timeout", "proxy-next-upstream", "ssl-redirect", "force-ssl-redirect"]
				.some(name => key === "nginx.ingress.kubernetes.io/" + name)), routeInvalid);
	for (const other of items) {
		if (other.metadata?.uid === ingress.metadata.uid) continue;
		assert(other.metadata?.namespace === namespace && other.spec?.defaultBackend?.service?.name !== serviceName, routeInvalid);
		for (const rule of other.spec?.rules ?? []) {
			const hostOverlap = !rule.host || rule.host === host ||
				(rule.host.startsWith("*.") && host.endsWith(rule.host.slice(1)));
			for (const otherPath of rule.http?.paths ?? []) {
				const path = otherPath.path;
				const healthOverlap = typeof path === "string" && (path === "/healthz" ||
					(otherPath.pathType !== "Exact" && "/healthz".startsWith(path.endsWith("/") ? path : path + "/")));
				assert(otherPath.backend?.service?.name !== serviceName ||
					otherPath.backend.service.port?.name !== "http" && otherPath.backend.service.port?.number !== 8080, routeInvalid);
				assert(!hostOverlap || !healthOverlap, routeInvalid);
			}
		}
	}
	const service = get("service", serviceName);
	const endpoints = get("endpoints", serviceName);
	const ports = (service.spec?.ports ?? []).filter((port: any) => port.port === 8080 && port.name === "http" && port.protocol === "TCP");
	assert(identity(service, serviceName) && service.spec?.type === "ClusterIP" && identity(endpoints, serviceName) &&
		Array.isArray(endpoints.subsets) && ports.length === 1, routeInvalid);
	const [servicePort] = ports;
	const addresses = endpoints.subsets.flatMap((subset: any) => {
		const ports = (subset.ports ?? []).filter((port: any) =>
			(port.name ?? "") === (servicePort.name ?? "") && port.protocol === "TCP" &&
			Number.isSafeInteger(port.port) && port.port > 0 && port.port <= 65_535);
		assert(ports.length === 1 && Array.isArray(subset.addresses), routeInvalid);
		return subset.addresses.map((address: any) => {
			const family = isIP(address.ip);
			assert(family && address.targetRef?.kind === "Pod" && address.targetRef.namespace === namespace && address.targetRef.uid, routeInvalid);
			return family === 6 ? `[${address.ip}]:${ports[0].port}` : `${address.ip}:${ports[0].port}`;
		});
	});
	assert(addresses.length > 0 && addresses.length <= 64 && new Set(addresses).size === addresses.length, routeInvalid);
	return {
		ingressUid: ingress.metadata.uid, ingressVersion: ingress.metadata.resourceVersion,
		serviceUid: service.metadata.uid, serviceVersion: service.metadata.resourceVersion,
		endpointsUid: endpoints.metadata.uid, endpointsVersion: endpoints.metadata.resourceVersion,
		upstream: namespace + "-" + serviceName + "-8080", addresses: addresses.sort(),
	};
}

function verifyControllerRouteUniqueness(kube: Kube, route: Route, input: RouteInput, watchedNamespace?: string) {
	const origin = previewSamplingOrigin(input.origin);
	const flags = watchedNamespace ? ["-n", watchedNamespace] : ["-A"];
	const { items } = JSON.parse(kube(["get", "ingress", ...flags, "--chunk-size=0", "-o", "json"]));
	assert(Array.isArray(items) && items.length <= 2_000, routeInvalid);
	const count = items.filter(item => item.metadata?.uid === route.ingressUid);
	assert(count.length === 1 && count[0].metadata.resourceVersion === route.ingressVersion, routeInvalid);
	const backends = new Set<string>();
	for (const ingress of items) {
		if (ingress.metadata?.uid === route.ingressUid) continue;
		const namespace = ingress.metadata?.namespace;
		assert(typeof namespace === "string" && namespace, routeInvalid);
		const rules = ingress.spec?.rules ?? [];
		for (const rule of rules) {
			const host = rule.host;
			const overlap = !host || host === origin.hostname || (host.startsWith("*.") && origin.hostname.endsWith(host.slice(1)));
			for (const path of rule.http?.paths ?? []) {
				const backend = path.backend?.service;
				const selector = backend?.port?.number ?? backend?.port?.name;
				if (backend?.name && selector != null) backends.add(`${namespace}-${backend.name}-${selector}`);
				assert(!overlap || path.pathType === "Exact" && path.path !== "/healthz" ||
					path.pathType === "Prefix" && path.path !== "/" && path.path !== "/healthz", routeInvalid);
			}
		}
		const backend = ingress.spec?.defaultBackend?.service;
		if (backend?.name) backends.add(`${namespace}-${backend.name}-${backend.port?.number ?? backend.port?.name}`);
	}
	assert(!backends.has(route.upstream) && !backends.has(route.upstream.replace(/-8080$/u, "-http")), routeInvalid);
}

const defaultAccessStart = /^(?<time>\S+) (?<remote>\S+) - \S+ \[(?<nginxTime>[^\]]+)\] "(?<request>[^"]+)" (?<tail>.*)$/u;
const defaultAccessTail = /^(?<status>\d{3}) \d+ "[^"]*" "[^"]*" \d+ \d+(?:\.\d+)? \[(?<upstream>[^\]]+)\] \[(?<alternative>[^\]]*)\] (?<upstreamAddr>\S+) \d+ \d+(?:\.\d+)? (?<upstreamStatus>\d{3}) \S+$/u;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function defaultNginxTime(stamp: string) {
	const fields = /^(\d\d)\/([A-Z][a-z]{2})\/(\d{4}):(\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)$/u.exec(stamp);
	assert(fields && months.includes(fields[2]!), matchInvalid);
	const month = String(months.indexOf(fields[2]!) + 1).padStart(2, "0");
	return observedLogTime(`${fields[3]}-${month}-${fields[1]}T${fields[4]}${fields[5]}:${fields[6]}`);
}

function observedLogTime(value: string): number {
	assert(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u.test(value), matchInvalid);
	const time = Date.parse(value);
	assert(Number.isFinite(time), matchInvalid);
	return time;
}

export function bindPreviewSourceSample(target: Target, path: SamplePath, now: Date, limit = Infinity, address?: string): Sample {
	previewSamplingOrigin(target.origin);
	assert(/^[1-9]\d{0,15}$/u.test(target.run) && /^[1-9]\d{0,8}$/u.test(target.attempt),
		"PREVIEW_SOURCE_BINDING_INVALID");
	const token = randomBytes(32).toString("hex");
	const expires = Math.min(now.getTime() + maxSampleAge, limit);
	assert(expires > now.getTime() && (address === undefined || isIP(address) === path.family), "PREVIEW_SOURCE_BINDING_INVALID");
	return {
		...path, token, run: target.run, attempt: target.attempt, origin: target.origin,
		requestPath: previewSamplingRequestPath(token), issuedAt: now.toISOString(),
		expiresAt: new Date(expires).toISOString(), ...(address ? { address } : {}),
	};
}

function sampleTime(value: string): number {
	const time = Date.parse(value);
	assert(Number.isFinite(time) && new Date(time).toISOString() === value, matchInvalid);
	return time;
}

function operatorPayload(entry: Omit<OperatorInitiation, "signature">) {
	return Buffer.from(JSON.stringify(["agent-infra/preview-source-operator/v2",
		entry.subject, entry.user, entry.token, entry.run, entry.attempt, entry.origin,
		entry.family, entry.address, entry.requestPath, entry.requestedAt, entry.completedAt, entry.response]));
}

function sampleRequestWindow(sample: Sample, window: SourceRequestWindow) {
	const start = sampleTime(window.requestedAt);
	const end = sampleTime(window.completedAt);
	assert(start >= sampleTime(sample.issuedAt) && end >= start && end - start <= 5_000 &&
		end <= sampleTime(sample.expiresAt), matchInvalid);
	return { start, end };
}

function assertOperator(sample: Sample & { kind: "operator" }, evidence: {
	identity: OperatorIdentity; initiations: readonly OperatorInitiation[];
}) {
	assert(Array.isArray(evidence.initiations) && evidence.initiations.length > 0 && evidence.initiations.length <= 2,
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	const matches = evidence.initiations.filter(entry => entry?.token === sample.token);
	const [entry] = matches;
	assert(matches.length === 1 && entry && evidence.identity.subject === sample.operator && entry.subject === sample.operator &&
		entry.user === evidence.identity.user && entry.family === sample.family && entry.address === sample.address &&
		entry.token === sample.token && entry.run === sample.run && entry.attempt === sample.attempt &&
		entry.origin === sample.origin && entry.requestPath === sample.requestPath &&
		["accepted", "unknown"].includes(entry.response) &&
		typeof entry.signature === "string" && /^[a-zA-Z0-9_-]{342}$/u.test(entry.signature) &&
		verify("sha256", operatorPayload(entry), evidence.identity.publicKey, Buffer.from(entry.signature, "base64url")),
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	return sampleRequestWindow(sample, entry);
}

export async function initiatePreviewOperatorSample({ slot, sample, user, key, address, probe = probePreviewPlatformHealth, now = Date.now, persist }: {
	slot: string; sample: Sample; user: string; key: Buffer; address: string; probe?: typeof probePreviewPlatformHealth;
	now?: () => number;
	persist?: (entry: OperatorInitiation) => void;
}): Promise<OperatorInitiation> {
	const requestedAt = now();
	assert(sample.kind === "operator" && sample.operator && browserOperatorKeyIdentity(previewSlot(slot), key) === user &&
		sample.requestPath === previewSamplingRequestPath(sample.token) && requestedAt >= sampleTime(sample.issuedAt) &&
		requestedAt < sampleTime(sample.expiresAt) &&
		address === sample.address && isIP(address) === sample.family,
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	const entry = {
		subject: sample.operator, user, token: sample.token, run: sample.run, attempt: sample.attempt,
		origin: sample.origin, family: sample.family, address, requestPath: sample.requestPath,
	};
	const signInitiation = (window: SourceRequestWindow, response: OperatorInitiation["response"]) => {
		sampleRequestWindow(sample, window);
		const statement = { ...entry, requestedAt: window.requestedAt, completedAt: window.completedAt, response };
		const signed = { ...statement, signature: sign("sha256", operatorPayload(statement), key).toString("base64url") };
		persist?.(signed);
		return signed;
	};
	const window = await probe({ origin: sample.origin, token: sample.token, family: sample.family, address,
		validUntil: sampleTime(sample.expiresAt) }, undefined,
		(observed, response) => { if (response === "unknown") signInitiation(observed, response); });
	return signInitiation(window, "accepted");
}

function observedAddress(value: string, family: AddressFamily): string {
	assert(isIP(value) === family, matchInvalid);
	if (family === 4) return value + "/32";
	const canonical = new URL("http://[" + value + "]/").hostname.slice(1, -1);
	assert(!canonical.startsWith("::ffff:"), matchInvalid);
	return canonical + "/128";
}

type ControllerLog = { uid: string; truncated: boolean; bytes: string; containerId?: string; startedAt?: string };

export function reconcilePreviewSourceSamples({ target, samples, controller, controllers = controller ? [controller] : [], operator, now, route, requestsByToken }: {
	target: Target;
	samples: readonly Sample[];
	controller?: ControllerLog;
	controllers?: readonly ControllerLog[];
	operator: Parameters<typeof assertOperator>[1];
	now: Date;
	route?: Route;
	requestsByToken?: ReadonlyMap<string, SourceRequestWindow>;
}) {
	const hostname = previewSamplingOrigin(target.origin).hostname;
	assert(controllers.length > 0 && controllers.some(entry => entry.uid === target.controllerPodUid) &&
		new Set(controllers.map(entry => entry.uid)).size === controllers.length &&
		controllers.every(entry => !!entry.uid && !entry.truncated && (!entry.bytes || entry.bytes.endsWith("\n"))) &&
		controllers.reduce((sum, entry) => sum + Buffer.byteLength(entry.bytes), 0) <= maxLogBytes,
		"PREVIEW_SOURCE_LOG_INVALID");
	assert(samples.length <= 12 && new Set(samples.map(sample => sample.token)).size === samples.length,
		"PREVIEW_SOURCE_BINDING_INVALID");
	const lines = controllers.flatMap(origin => origin.bytes.trimEnd().split("\n").filter(Boolean).flatMap(line => {
		if (route) {
			const entry = defaultAccessStart.exec(line)?.groups;
			if (!entry) return [];
			assert(line.length <= 8192, matchInvalid);
			return [{ ...entry, controller: origin }];
		}
		try { return [{ ...JSON.parse(line), controller: origin }]; } catch { throw new Error("PREVIEW_SOURCE_LOG_INVALID"); }
	}));
	const observed = samples.map(sample => {
		assert(tokenPattern.test(sample.token) && sample.run === target.run &&
			sample.attempt === target.attempt && sample.origin === target.origin &&
			sample.requestPath === previewSamplingRequestPath(sample.token), "PREVIEW_SOURCE_BINDING_INVALID");
		const start = sampleTime(sample.issuedAt);
		const expires = sampleTime(sample.expiresAt);
		assert(expires > start && expires - start <= maxSampleAge && now.getTime() >= start && now.getTime() <= expires, matchInvalid);
		const requests = lines.filter(line => typeof line?.request === "string" &&
			line.request.split(" ")[1]?.includes("preview_source_probe=" + sample.token));
		assert(requests.length === 1, matchInvalid);
		const [line] = requests;
		assert(new RegExp("^GET " + sample.requestPath.replace("?", "\\?") + " HTTP/(?:1\\.[01]|2(?:\\.0)?|3(?:\\.0)?)$", "u").test(line.request), matchInvalid);
		const time = observedLogTime(line.time);
		if (route) {
			const parsed = defaultAccessTail.exec(line.tail)?.groups;
			assert(parsed && parsed.status === "200" && parsed.upstreamStatus === "200" &&
				parsed.upstream === route.upstream && parsed.alternative === "" &&
				route.addresses.includes(parsed.upstreamAddr!) && Math.abs(time - defaultNginxTime(line.nginxTime)) <= 1000, routeInvalid);
		} else {
			assert(line.host === hostname && (line.status === 200 || line.status === "200"), matchInvalid);
		}
		assert(time >= Math.floor(start / 1000) * 1000 && time <= expires && time <= now.getTime(), matchInvalid);
		const request = requestsByToken?.get(sample.token);
		const window = sample.kind === "operator" ? assertOperator(sample, operator) : request && sampleRequestWindow(sample, request);
		if (window) assert(time >= window.start && time <= window.end, matchInvalid);
		return { kind: sample.kind, family: sample.family, address: observedAddress(route ? line.remote : line.remote_addr, sample.family),
			...(sample.kind === "sandbox" ? { template: sample.template } : {}),
			controllerPodUid: line.controller.uid, controllerContainerId: line.controller.containerId,
			request: line.request, observedAt: new Date(time).toISOString(), origin: sample.origin, targetAddress: sample.address };
	});
	assert(observed.length > 0, matchInvalid);
	const families = new Set(observed.map(entry => entry.family));
	for (const family of families) {
		const sameFamily = observed.filter(entry => entry.family === family);
		assert(["runner", "sandbox", "operator", "outside"].every(kind => sameFamily.some(entry => entry.kind === kind)),
			matchInvalid);
		for (const entry of sameFamily) {
			assert(!sameFamily.some(other => other.kind !== entry.kind && other.address === entry.address),
				"PREVIEW_SOURCE_SHARED_ADDRESS");
		}
	}
	return {
		observations: observed,
		sandboxCidrs: [...new Set(observed.filter(entry => entry.kind === "sandbox").map(entry => entry.address))],
		operatorCidrs: [...new Set(observed.filter(entry => entry.kind === "runner" || entry.kind === "operator").map(entry => entry.address))],
	};
}

export function previewSourceCleanupTarget(inputs: Record<string, unknown>, currentRun: string) {
	const raw = inputs.original_sampling_attempt;
	if (inputs.command !== "cleanup-browser-source") {
		assert(raw === undefined || raw === "", "PREVIEW_SOURCE_CLEANUP_INPUT_INVALID");
		return;
	}
	assert(typeof raw === "string" && [undefined, false, "false"].includes(inputs.replace as boolean | string | undefined) &&
		![true, "true"].includes(inputs.check_access as boolean | string) &&
		["branch", "source_sha", "browser_declaration", "confirm_slot", "recovery_target", "pi_checkpoint_sample_sha256"]
			.every(key => inputs[key] === undefined || inputs[key] === ""), "PREVIEW_SOURCE_CLEANUP_INPUT_INVALID");
	const [run, attempt, extra] = raw.split("/");
	const original = previewRun(run, attempt);
	assert(extra === undefined && BigInt(original.runId) < BigInt(currentRun), "PREVIEW_SOURCE_CLEANUP_INPUT_INVALID");
	return original;
}

export function readPreviewSourceRunRecords(slot: string, run: string, attempt: string, kube: Kube, logParts?: number, requireComplete = false) {
	assert(/^[1-9]\d{0,15}$/u.test(run) && /^[1-9]\d{0,8}$/u.test(attempt) &&
		(logParts === undefined || Number.isSafeInteger(logParts) && logParts > 0 && logParts <= 4),
		"PREVIEW_SOURCE_BINDING_INVALID");
	const selected = previewSlot(slot);
	const logNamespace = previewNamespace(selected) + "-logs";
	const records: any[] = [];
	const chunks = [];
	for (let index = 0; index < (logParts ?? 5); index++) {
		const name = "preview-log-" + run + "-" + attempt + "-" + (index + 1);
		const raw = kube(["get", "secret", name, "-n", logNamespace, "--ignore-not-found", "-o", "json"]);
		if (!raw && logParts === undefined && chunks.length > 0) {
			if (requireComplete) continue;
			break;
		}
		assert(raw && index < 4 && index === chunks.length, "PREVIEW_SOURCE_LOG_INVALID");
		const item = JSON.parse(raw);
		assert(item.kind === "Secret" && item.immutable === true && item.metadata?.name === name &&
			item.metadata.namespace === logNamespace && item.metadata.uid &&
			item.metadata.labels?.["agent-infra.agora.io/preview-log"] === selected, "PREVIEW_SOURCE_LOG_INVALID");
		chunks.push(gunzipSync(Buffer.from(item.data?.["output.log.gz"] ?? "", "base64"), { maxOutputLength: maxLogBytes }));
	}
	const output = Buffer.concat(chunks).toString("utf8");
	if (requireComplete) {
		// Legacy writers split a single local file into full 512 KiB parts and a final tail.
		assert(chunks.slice(0, -1).every(chunk => chunk.length === maxLogBytes) &&
			chunks.at(-1)!.length < maxLogBytes && output.startsWith("sample-browser-source " + selected + "\n") &&
			output.endsWith("\n"), "PREVIEW_SOURCE_LOG_INVALID");
	}
	for (const row of output.split("\n")) {
		if (row.startsWith("{\"phase\":")) records.push(JSON.parse(row));
	}
	return records;
}

export function previewPendingCleanupLog(slot: string, run: string, attempt: string, kube: Kube) {
	previewRun(run, attempt);
	const selected = previewSlot(slot);
	const namespace = previewNamespace(selected) + "-logs";
	// Parts 1–4 contain the original journal and part 5 detects an oversized original log.
	const name = "preview-log-" + run + "-" + attempt + "-6";
	const read = (): unknown => {
		const raw = kube(["get", "secret", name, "-n", namespace, "--ignore-not-found", "-o", "json"]);
		if (!raw) return;
		const item = JSON.parse(raw);
		assert(item.kind === "Secret" && item.type === "Opaque" && item.immutable === true &&
			item.metadata?.name === name && item.metadata.namespace === namespace && item.metadata.uid &&
			item.metadata.labels?.["agent-infra.agora.io/preview-log"] === selected, "PREVIEW_SOURCE_LOG_INVALID");
		return JSON.parse(gunzipSync(Buffer.from(item.data["output.log.gz"], "base64"), { maxOutputLength: 16 * 1024 }).toString("utf8"));
	};
	return {
		read,
		save(snapshot: unknown) {
			const body = {
				apiVersion: "v1", kind: "Secret", type: "Opaque", immutable: true,
				metadata: { name, namespace, labels: { "agent-infra.agora.io/preview-log": selected } },
				data: { "output.log.gz": gzipSync(JSON.stringify(snapshot)).toString("base64") },
			};
			try {
				kube(["create", "-n", namespace, "-f", "-", "-o", "name"], JSON.stringify(body));
			} catch {
				// A lost CREATE reply is safe only if the same immutable snapshot is readable.
			}
			assert(isDeepStrictEqual(read(), snapshot), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
		},
	};
}

function oneRecord(records: readonly any[], phase: string) {
	const values = records.filter(entry => entry.phase === phase);
	assert(values.length === 1, "PREVIEW_SOURCE_BINDING_INVALID");
	return values[0];
}

type RecoveryTarget = {
	slot: ReturnType<typeof previewSlot>;
	namespace: string; run: string; attempt: string; clusterUid: string;
	namespaceUid: string; installationId: string;
	executor?: string; sourceSha?: string; origin?: string;
};

export function readPreviewSourceRecovery(target: RecoveryTarget, kube: Kube, execute?: Parameters<typeof readPreviewAttempt>[2]) {
	const { slot, run, attempt } = target;
	const history = readPreviewAttempt(run, attempt, execute);
	assert(isCompletedPreviewAttempt(history, run, attempt, slot, false, false, "sample-browser-source") &&
		/^[a-f0-9]{40}$/u.test(history.head_sha ?? "") &&
		(target.executor === undefined || history.head_sha === target.executor), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	const records = readPreviewSourceRunRecords(slot, run, attempt, kube, undefined, true);
	const binding = oneRecord(records, "sampling-binding");
	const invalid = "PREVIEW_SOURCE_BINDING_INVALID";
	assert(target.namespaceUid && target.installationId &&
		Object.entries({ ...target, executor: history.head_sha }).every(([key, value]) => binding[key] === value) &&
		/^[a-f0-9]{40}$/u.test(binding.sourceSha), invalid);
	previewSamplingOrigin(binding.origin);

	const addresses: { family: AddressFamily; address: string }[] = binding.addresses;
	assert(Array.isArray(addresses) && addresses.length > 0 && addresses.length <= 2 &&
		addresses.every(endpoint => [4, 6].includes(endpoint?.family) && isIP(endpoint.address) === endpoint.family) &&
		new Set(addresses.map(endpoint => endpoint.family)).size === addresses.length, invalid);
	const challenges = records.filter(entry => entry.phase === "sample-challenge");
	const tokens = new Set(challenges.map(entry => entry.binding?.token));
	assert(tokens.size === challenges.length, invalid);
	const sandbox = challenges.filter(entry => entry.binding?.kind === "sandbox");
	assert(new Set(sandbox.map(({ binding }) => binding.template + "/" + binding.family)).size === sandbox.length, invalid);

	const starts = records.filter(entry => entry.phase === "placement-starting");
	const probes = new Map<string, { origin: string; token: string; family: AddressFamily; address: string }>();
	for (const start of starts) {
		const challenge = sandbox.find(entry => entry.binding.token === start.token);
		assert(challenge && records.indexOf(binding) < records.indexOf(challenge) &&
			records.indexOf(challenge) < records.indexOf(start), invalid);
		const sample = challenge.binding;
		const lifetime = Date.parse(sample.expiresAt) - Date.parse(sample.issuedAt);
		assert(sample.template === start.template && sample.family === start.family &&
			sample.run === run && sample.attempt === attempt && sample.origin === binding.origin &&
			sample.expiresAt === start.operation?.expiresAt && lifetime > 0 && lifetime <= maxSampleAge &&
			sample.requestPath === previewSamplingRequestPath(sample.token) &&
			addresses.some(endpoint => endpoint.family === sample.family && endpoint.address === sample.address), invalid);
		probes.set(start.name, { origin: sample.origin, token: sample.token, family: sample.family, address: sample.address });
	}

	const ready = records.filter(entry => entry.phase === "sampling-awaiting-controller-reconciliation");
	assert(ready.length <= 1, invalid);
	if (ready.length === 1) {
		const end = ready[0];
		assert(end.run === run && end.attempt === attempt && starts.length > 0 && starts.length === sandbox.length &&
			records.at(-1) === end && starts.every(start => {
				const named = records.filter(entry => entry.name === start.name);
				return named.some(entry => entry.phase === "placement-terminal" && entry.status === "Succeeded") &&
					named.some(entry => entry.phase === "placement-cleaned");
			}), invalid);
	}
	return { records, binding, probes, executor: history.head_sha };
}

export function previewSourceChallenges(slot: string, run: string, attempt: string, records: readonly any[], kind: "operator" | "outside", now = Date.now()) {
	const binding = oneRecord(records, "sampling-binding");
	const end = oneRecord(records, "sampling-awaiting-controller-reconciliation");
	assert(binding.slot === slot && binding.namespace === previewNamespace(previewSlot(slot)) &&
		binding.run === run && binding.attempt === attempt && end.run === run && end.attempt === attempt &&
		binding.namespaceUid && binding.installationId && /^[a-f0-9]{40}$/u.test(binding.sourceSha) &&
		Number.isSafeInteger(binding.scopeExpiresAt) && now < binding.scopeExpiresAt &&
		browserOperatorKeyIdentity(previewSlot(slot), binding.operatorIdentity.publicKey) === binding.operatorIdentity.user,
		"PREVIEW_SOURCE_BINDING_INVALID");
	assert(kind === "operator" || kind === "outside", "PREVIEW_SOURCE_BINDING_INVALID");
	const samples: Sample[] = records.filter(entry => entry.phase === "sample-challenge" &&
		entry.binding?.kind === kind).map(entry => entry.binding);
	const challenge = { kind, slot, run, attempt, origin: binding.origin, scopeExpiresAt: binding.scopeExpiresAt,
		namespaceUid: binding.namespaceUid, installationId: binding.installationId, sourceSha: binding.sourceSha,
		scopeReleaseRun: binding.scopeReleaseRun, scopeReleaseAttempt: binding.scopeReleaseAttempt,
		addresses: binding.addresses, identity: binding.operatorIdentity, samples };
	verifySourceChallenge(challenge, slot, now);
	return challenge;
}

function verifySourceChallenge(challenge: ReturnType<typeof previewSourceChallenges>, slot: string, now: number) {
	previewSamplingOrigin(challenge.origin);
	assert(challenge.slot === slot && /^[1-9]\d{0,15}$/u.test(challenge.run) && /^[1-9]\d{0,8}$/u.test(challenge.attempt) &&
		challenge.namespaceUid && challenge.installationId && /^[a-f0-9]{40}$/u.test(challenge.sourceSha) &&
		Number.isSafeInteger(challenge.scopeReleaseRun) && challenge.scopeReleaseRun > 0 &&
		Number.isSafeInteger(challenge.scopeReleaseAttempt) && challenge.scopeReleaseAttempt > 0 &&
		Number.isSafeInteger(challenge.scopeExpiresAt) && now < challenge.scopeExpiresAt &&
		challenge.identity?.subject && browserOperatorKeyIdentity(previewSlot(slot), challenge.identity.publicKey) === challenge.identity.user &&
		["operator", "outside"].includes(challenge.kind) && Array.isArray(challenge.samples) &&
		challenge.samples.length === challenge.addresses?.length &&
		Array.isArray(challenge.addresses) && challenge.addresses.length > 0 && challenge.addresses.length <= 2 &&
		new Set(challenge.samples.map(sample => sample.token)).size === challenge.samples.length &&
		new Set(challenge.addresses.map(endpoint => endpoint.family)).size === challenge.addresses.length &&
		challenge.addresses.every(endpoint => challenge.samples.filter(sample => sample.family === endpoint.family).length === 1) &&
		challenge.samples.every(sample =>
			sample.run === challenge.run && sample.attempt === challenge.attempt && sample.origin === challenge.origin &&
			sample.kind === challenge.kind &&
			(sample.kind !== "operator" || sample.operator === challenge.identity.subject) &&
			sample.requestPath === previewSamplingRequestPath(sample.token) &&
			sampleTime(sample.issuedAt) <= now && now < sampleTime(sample.expiresAt) &&
			sampleTime(sample.expiresAt) <= challenge.scopeExpiresAt &&
			challenge.addresses.some((entry: { family: number; address: string }) => entry.family === sample.family &&
				entry.address === sample.address && isIP(entry.address) === entry.family)), "PREVIEW_SOURCE_BINDING_INVALID");
}

function sha256(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

export function verifyDeliveredPreviewSourceChallenge(bytes: Buffer, slot: string, run: string, attempt: string,
	deliveredSha256: string, now = Date.now()) {
	assert(/^[a-f0-9]{64}$/u.test(deliveredSha256) && sha256(bytes) === deliveredSha256, "PREVIEW_SOURCE_BINDING_INVALID");
	const challenge = JSON.parse(bytes.toString("utf8")) as ReturnType<typeof previewSourceChallenges>;
	assert(challenge.run === run && challenge.attempt === attempt, "PREVIEW_SOURCE_BINDING_INVALID");
	verifySourceChallenge(challenge, slot, now);
	return challenge;
}

function recordSampleIntent(directory: string, sample: Sample) {
	const info = lstatSync(directory);
	assert(info.isDirectory() && (info.mode & 0o077) === 0 && info.uid === process.getuid?.() &&
		realpathSync(directory) === directory, "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	const path = sampleIntentPath(directory, sample);
	let file: number;
	try { file = openSync(path, "wx", 0o600); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
		throw error;
	}
	try {
		writeFileSync(file, JSON.stringify({ state: "intent", sample }) + "\n");
		fsyncSync(file);
	} finally {
		closeSync(file);
	}
}

function sampleIntentPath(directory: string, sample: Sample) {
	return join(directory, "preview-source-" + sample.run + "-" + sample.attempt + "-" + sample.token + ".json");
}

export function reconcileProtectedPreviewSourceRun({ slot, run, attempt, logParts, operator, pod, kube, clock = () => new Date() }: {
	slot: string; run: string; attempt: string; logParts: number; operator: readonly OperatorInitiation[];
	pod: string; kube: Kube; clock?: () => Date;
}) {
	const started = clock();
	assert(/^[a-z0-9][a-z0-9.-]{0,252}$/u.test(pod), "PREVIEW_SOURCE_BINDING_INVALID");
	const selected = previewSlot(slot);
	const namespace = previewNamespace(selected);
	const records = readPreviewSourceRunRecords(slot, run, attempt, kube, logParts);
	const binding = oneRecord(records, "sampling-binding");
	const completed = oneRecord(records, "sampling-awaiting-controller-reconciliation");
	assert(binding.run === run && binding.attempt === attempt && binding.namespace === namespace &&
		completed.run === run && completed.attempt === attempt && binding.namespaceUid && binding.installationId &&
		/^[a-z0-9][a-z0-9-]{0,62}$/u.test(binding.controllerNamespace) &&
		binding.operatorIdentity?.subject && browserOperatorKeyIdentity(selected, binding.operatorIdentity.publicKey) === binding.operatorIdentity.user,
		"PREVIEW_SOURCE_BINDING_INVALID");
	const samples: Sample[] = records.filter(entry => entry.phase === "sample-challenge").map(entry => entry.binding);
	assert(samples.length > 0, "PREVIEW_SOURCE_BINDING_INVALID");
	const checkRoute = () => {
		const live = readPreviewSamplingRoute(kube, binding);
		assert(isDeepStrictEqual(live, binding.route), routeInvalid);
		return live;
	};
	const route = checkRoute();
	const requestsByToken = new Map<string, SourceRequestWindow>();
	for (const sample of samples) {
		if (sample.kind !== "sandbox" && sample.kind !== "runner") continue;
		const phase = sample.kind === "sandbox" ? "placement-terminal" : "runner-terminal";
		const matches = records.filter(entry => entry.phase === phase && entry.token === sample.token);
		assert(matches.length === 1 && (sample.kind === "runner" ? matches[0].status === 200 :
			matches[0].status === "Succeeded" && matches[0].template === sample.template &&
			records.some(entry => entry.phase === "placement-cleaned" && entry.name === matches[0].name)),
			"PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
		const window = sample.kind === "runner" ? matches[0] : matches[0].request;
		assert(window, "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
		sampleRequestWindow(sample, window);
		requestsByToken.set(sample.token, window);
	}
	const currentPod = (name: string) => {
		const observed = JSON.parse(kube(["get", "pod", name, "-n", binding.controllerNamespace, "-o", "json"]));
		assert(observed.metadata?.name === name && observed.metadata.namespace === binding.controllerNamespace &&
			observed.metadata.uid && !observed.metadata.deletionTimestamp &&
			observed.metadata.labels?.["app.kubernetes.io/name"] === "ingress-nginx" &&
			observed.status?.containerStatuses?.some((entry: any) => entry.name === "controller" && entry.ready),
			"PREVIEW_SOURCE_LOG_INVALID");
		const container = observed.status.containerStatuses.find((entry: any) => entry.name === "controller");
		const spec = observed.spec?.containers?.find((entry: any) => entry.name === "controller");
		const args = spec?.args ?? [];
		const controllerClassArgs = args.filter((arg: string) => arg.startsWith("--controller-class="));
		const ingressClass = JSON.parse(kube(["get", "ingressclass", binding.ingressClass, "-o", "json"]));
		const chartController = controllerClassArgs[0]?.slice("--controller-class=".length) ?? "k8s.io/ingress-nginx";
		assert(ingressClass.metadata?.name === binding.ingressClass && ingressClass.metadata.uid &&
			ingressClass.metadata.resourceVersion && !ingressClass.metadata.deletionTimestamp &&
			controllerClassArgs.length <= 1 && ingressClass.spec?.controller === chartController, "PREVIEW_SOURCE_LOG_INVALID");
		const configArgs = args.filter((arg: string) => arg.startsWith("--configmap="));
		const config = configArgs[0]?.slice("--configmap=".length).replace("$(POD_NAMESPACE)", binding.controllerNamespace);
		assert(configArgs.length === 1 && config?.startsWith(binding.controllerNamespace + "/") &&
			!args.some((arg: string) => arg.includes("template") || arg.startsWith("--enable-ssl-passthrough")) &&
			!(spec?.volumeMounts ?? []).some((mount: any) => /^\/(etc\/nginx|etc\/ingress-controller\/template)(\/|$)/u.test(mount.mountPath)) &&
			container.containerID && container.imageID && Number.isSafeInteger(container.restartCount), "PREVIEW_SOURCE_LOG_INVALID");
		const configName = config.slice(binding.controllerNamespace.length + 1);
		assert(/^[a-z0-9][a-z0-9.-]{0,252}$/u.test(configName), "PREVIEW_SOURCE_LOG_INVALID");
		const map = JSON.parse(kube(["get", "configmap", configName, "-n", binding.controllerNamespace, "-o", "json"]));
		assert(map.kind === "ConfigMap" && map.metadata?.name === configName && map.metadata.namespace === binding.controllerNamespace &&
			map.metadata.uid && map.metadata.resourceVersion && !map.metadata.deletionTimestamp &&
			Object.keys(map.data ?? {}).length === 0 && Object.keys(map.binaryData ?? {}).length === 0, "PREVIEW_SOURCE_LOG_INVALID");
		const startedAt = container.state?.running?.startedAt;
		const watched = args.filter((arg: string) => arg.startsWith("--watch-namespace="));
		const watchedNamespace = watched[0]?.slice("--watch-namespace=".length) || undefined;
		assert(watched.length <= 1 && (!watchedNamespace || watchedNamespace === binding.namespace) &&
			!args.some((arg: string) => arg.startsWith("--watch-namespace-selector")) &&
			typeof startedAt === "string", "PREVIEW_SOURCE_LOG_INVALID");
		return { uid: observed.metadata.uid, containerId: container.containerID, restartCount: container.restartCount, startedAt, watchedNamespace,
			imageID: container.imageID, configUid: map.metadata.uid, configVersion: map.metadata.resourceVersion,
			ingressClassUid: ingressClass.metadata.uid, ingressClassVersion: ingressClass.metadata.resourceVersion };
	};
	const listPods = () => {
		const list = JSON.parse(kube(["get", "pods", "-n", binding.controllerNamespace, "-l", "app.kubernetes.io/name=ingress-nginx", "-o", "json"]));
		assert(Array.isArray(list.items) && list.items.length > 0 && list.items.length <= 8, "PREVIEW_SOURCE_LOG_INVALID");
		const names: string[] = list.items.map((item: any) => item.metadata?.name);
		assert(names.includes(pod) && names.every(name => /^[a-z0-9][a-z0-9.-]{0,252}$/u.test(name)) &&
			new Set(names).size === names.length, "PREVIEW_SOURCE_LOG_INVALID");
		return names.sort();
	};
	const pods = listPods();
	const current = currentPod(pod);
	const earliest = Math.min(...samples.map(sample => sampleTime(sample.issuedAt)));
	assert(started.getTime() - earliest <= maxSampleAge && earliest <= started.getTime() &&
		Number.isSafeInteger(binding.scopeExpiresAt) && started.getTime() < binding.scopeExpiresAt &&
		Number.isSafeInteger(binding.scopeReleaseRun) && binding.scopeReleaseRun > 0 &&
		Number.isSafeInteger(binding.scopeReleaseAttempt) && binding.scopeReleaseAttempt > 0 &&
		samples.every(sample => sampleTime(sample.expiresAt) <= binding.scopeExpiresAt), matchInvalid);
	verifyControllerRouteUniqueness(kube, route, binding, current.watchedNamespace);
	let remaining = maxLogBytes;
	const controllers: ControllerLog[] = [];
	const controllerUids = [];
	for (const name of pods) {
		const before = currentPod(name);
		assert(before.configUid === current.configUid && before.configVersion === current.configVersion &&
			before.ingressClassUid === current.ingressClassUid && before.ingressClassVersion === current.ingressClassVersion &&
			before.watchedNamespace === current.watchedNamespace && observedLogTime(before.startedAt) <= earliest, "PREVIEW_SOURCE_LOG_INVALID");
		const bytes = kube(["logs", name, "-n", binding.controllerNamespace, "-c", "controller", "--timestamps=true",
			"--since-time=" + new Date(earliest - logLeadInMs).toISOString(), "--limit-bytes=" + (remaining + 1)]);
		const after = currentPod(name);
		remaining -= Buffer.byteLength(bytes);
		const firstTimestamp = bytes.split(/\s/u, 1)[0];
		assert(isDeepStrictEqual(before, after) && remaining > 0 && bytes.endsWith("\n") && firstTimestamp &&
			observedLogTime(firstTimestamp) <= earliest, "PREVIEW_SOURCE_LOG_INVALID");
		controllers.push({ uid: before.uid, containerId: before.containerId, startedAt: before.startedAt, truncated: false, bytes });
		controllerUids.push(before.uid);
	}
	assert(isDeepStrictEqual(listPods(), pods) && isDeepStrictEqual(currentPod(pod), current), "PREVIEW_SOURCE_LOG_INVALID");
	checkRoute();
	verifyControllerRouteUniqueness(kube, route, binding, current.watchedNamespace);
	const target = { run, attempt, origin: binding.origin, controllerPodUid: current.uid };
	const now = clock();
	assert(now.getTime() < binding.scopeExpiresAt && samples.every(sample => now.getTime() < sampleTime(sample.expiresAt)), matchInvalid);
	const candidate = reconcilePreviewSourceSamples({ target, samples, operator: { identity: binding.operatorIdentity, initiations: operator }, now, route,
		controllers, requestsByToken });
	return {
		kind: "preview-browser-source-observations",
		slot: selected, namespaceUid: binding.namespaceUid, installationId: binding.installationId,
		run, attempt, source: binding.sourceSha, executor: binding.executor, origin: target.origin,
		controllerImageId: current.imageID, controllerConfigUid: current.configUid, controllerUids, route,
		scopeReleaseRun: binding.scopeReleaseRun, scopeReleaseAttempt: binding.scopeReleaseAttempt,
		verifiedAt: now.toISOString(), validUntil: new Date(Math.min(...samples.map(sample => sampleTime(sample.expiresAt)))).toISOString(),
		observations: candidate.observations,
		runnerPlacement: { state: "unconfirmed", pool: binding.runnerPool, name: binding.runner, instance: binding.instance,
			connections: records.filter(entry => entry.phase === "runner-terminal").map(({ family, localAddress }) => ({ family, localAddress })) },
		candidatePlacements: records.filter(entry => entry.phase === "placement-terminal"),
	};
}

async function main() {
	try {
		if (process.argv[2] === "challenges") {
			const [slot, run, attempt, parts, kind, kubeconfig, output] = process.argv.slice(3);
			assert(process.argv.length === 10 && (kind === "operator" || kind === "outside") && [kubeconfig, output].every(path => path && isAbsolute(path)), "PREVIEW_SOURCE_BINDING_INVALID");
			await privateBytes(kubeconfig!);
			const kube: Kube = args => execFileSync("kubectl", ["--kubeconfig", kubeconfig!, "--request-timeout=10s", ...args],
				{ encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
			const records = readPreviewSourceRunRecords(slot!, run!, attempt!, kube, Number(parts));
			const binding = oneRecord(records, "sampling-binding");
			assert(isDeepStrictEqual(readPreviewSamplingRoute(kube, binding), binding.route), routeInvalid);
			const bytes = Buffer.from(JSON.stringify(previewSourceChallenges(slot!, run!, attempt!, records, kind)) + "\n");
			writeFileSync(output!, bytes, { flag: "wx", mode: 0o600 });
			process.stdout.write(JSON.stringify({ slot, run, attempt, kind, sha256: sha256(bytes) }) + "\n");
		} else if (process.argv[2] === "operator" || process.argv[2] === "recover-operator") {
			const [slot, run, attempt, expectedSha256, challengeFile, directory, output] = process.argv.slice(3);
			assert(process.argv.length === 10 && [challengeFile, directory, output].every(path => path && isAbsolute(path)),
				"PREVIEW_SOURCE_OPERATOR_INVALID");
			const challenge = verifyDeliveredPreviewSourceChallenge(await privateBytes(challengeFile!), slot!, run!, attempt!, expectedSha256!);
			assert(challenge.kind === "operator", "PREVIEW_SOURCE_OPERATOR_INVALID");
			if (process.argv[2] === "recover-operator") {
				const recovered = [];
				for (const sample of challenge.samples.filter((entry: Sample) => entry.kind === "operator")) {
					const intent = await privateJson(sampleIntentPath(directory!, sample));
					assert(intent.state === "intent" && isDeepStrictEqual(intent.sample, sample), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
					const sentPath = sampleIntentPath(directory!, sample) + ".sent";
					assert(lstatSync(sentPath, { throwIfNoEntry: false }), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
					const initiation = await privateJson(sentPath);
					assertOperator(sample, { identity: challenge.identity, initiations: [initiation] });
					recovered.push(initiation);
				}
				writeFileSync(output!, JSON.stringify(recovered) + "\n", { flag: "wx", mode: 0o600 });
				return;
			}
			const key = await readReservedBrowserOperatorKey(directory!);
			const file = openSync(output!, "wx", 0o600);
			try {
				const receipts = [];
				for (const sample of challenge.samples.filter((entry: Sample) => entry.kind === "operator")) {
					recordSampleIntent(directory!, sample);
					const path = sampleIntentPath(directory!, sample);
					const secureWrite = { flag: "wx", mode: 0o600, flush: true };
					try {
						const receipt = await initiatePreviewOperatorSample({ slot: slot!, sample, address: sample.address!, user: challenge.identity.user, key,
							persist: initiation => writeFileSync(path + ".sent", JSON.stringify(initiation) + "\n", secureWrite) });
						receipts.push(receipt);
					} catch (error) {
						if (error instanceof SourceProbeFailure && error.beforeRequest) writeFileSync(path + ".not-sent", "TLS request was not sent\n", secureWrite);
						throw error;
					}
				}
				writeFileSync(file, JSON.stringify(receipts) + "\n");
			} finally {
				closeSync(file);
			}
		} else if (process.argv[2] === "outside") {
			const [slot, run, attempt, expectedSha256, challengeFile, directory, output] = process.argv.slice(3);
			assert(process.argv.length === 10 && [challengeFile, directory, output].every(path => path && isAbsolute(path)), "PREVIEW_SOURCE_BINDING_INVALID");
			const challenge = verifyDeliveredPreviewSourceChallenge(await privateBytes(challengeFile!), slot!, run!, attempt!, expectedSha256!);
			assert(challenge.kind === "outside", "PREVIEW_SOURCE_BINDING_INVALID");
			const file = openSync(output!, "wx", 0o600);
			try {
				const results = [];
				for (const sample of challenge.samples.filter((entry: Sample) => entry.kind === "outside")) {
					assert(Date.now() < sampleTime(sample.expiresAt), "PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
					recordSampleIntent(directory!, sample);
					results.push(await probePreviewPlatformHealth({ origin: sample.origin, token: sample.token,
						family: sample.family, address: sample.address!, validUntil: sampleTime(sample.expiresAt) }));
				}
				writeFileSync(file, JSON.stringify(results) + "\n");
			} finally {
				closeSync(file);
			}
		} else {
			const [slot, run, attempt, parts, kubeconfig, controllerPod, operatorFile, output] = process.argv.slice(2);
			assert(process.argv.length === 10 && [kubeconfig, operatorFile, output].every(path => path && isAbsolute(path)),
				"PREVIEW_SOURCE_BINDING_INVALID");
			await privateBytes(kubeconfig!);
			const operator = await privateJson(operatorFile!) as OperatorInitiation[];
			const kube: Kube = args => execFileSync("kubectl", ["--kubeconfig", kubeconfig!, "--request-timeout=10s", ...args],
				{ encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
			const receipt = reconcileProtectedPreviewSourceRun({ slot: slot!, run: run!, attempt: attempt!,
				logParts: Number(parts), pod: controllerPod!, operator, kube });
			assert(Date.now() < sampleTime(receipt.validUntil), matchInvalid);
			writeFileSync(output!, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
		}
	} catch (error) {
		const code = error instanceof Error && /^PREVIEW_SOURCE_[A-Z_]+$/u.test(error.message) ? error.message : matchInvalid;
		process.stderr.write(code + "\n");
		process.exitCode = 1;
	}
}

if (import.meta.main) await main();
