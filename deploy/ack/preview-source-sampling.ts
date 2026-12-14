import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, sign, verify } from "node:crypto";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { browserOperatorKeyIdentity, readReservedBrowserOperatorKey } from "./preview-browser-operator.ts";
import { privateBytes, privateJson } from "./private-input.ts";
import { previewSamplingOrigin, previewSamplingRequestPath, probePreviewPlatformHealth } from "./preview-source-probe.ts";
import { previewNamespace, previewSlot } from "./preview-slot.ts";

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
	requestPath: string;
	requestedAt: string;
	completedAt: string;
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

export function bindPreviewSourceSample(target: Target, path: SamplePath, now: Date): Sample {
	previewSamplingOrigin(target.origin);
	assert(/^[1-9]\d{0,15}$/u.test(target.run) && /^[1-9]\d{0,8}$/u.test(target.attempt),
		"PREVIEW_SOURCE_BINDING_INVALID");
	const token = randomBytes(32).toString("hex");
	return {
		...path, token, run: target.run, attempt: target.attempt, origin: target.origin,
		requestPath: previewSamplingRequestPath(token), issuedAt: now.toISOString(),
		expiresAt: new Date(now.getTime() + maxSampleAge).toISOString(),
	};
}

function sampleTime(value: string): number {
	const time = Date.parse(value);
	assert(Number.isFinite(time) && new Date(time).toISOString() === value, matchInvalid);
	return time;
}

function operatorPayload(entry: Omit<OperatorInitiation, "signature">) {
	return Buffer.from(JSON.stringify(["agent-infra/preview-source-operator/v1",
		entry.subject, entry.user, entry.token, entry.run, entry.attempt, entry.origin,
		entry.family, entry.requestPath, entry.requestedAt, entry.completedAt]));
}

function assertOperator(sample: Sample & { kind: "operator" }, evidence: {
	identity: OperatorIdentity; initiations: readonly OperatorInitiation[];
}) {
	assert(Array.isArray(evidence.initiations) && evidence.initiations.length > 0 && evidence.initiations.length <= 2,
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	const matches = evidence.initiations.filter(entry => entry?.token === sample.token);
	const [entry] = matches;
	assert(matches.length === 1 && entry && evidence.identity.subject === sample.operator && entry.subject === sample.operator &&
		entry.user === evidence.identity.user && entry.family === sample.family &&
		entry.token === sample.token && entry.run === sample.run && entry.attempt === sample.attempt &&
		entry.origin === sample.origin && entry.requestPath === sample.requestPath &&
		typeof entry.signature === "string" && /^[a-zA-Z0-9_-]{342}$/u.test(entry.signature) &&
		verify("sha256", operatorPayload(entry), evidence.identity.publicKey, Buffer.from(entry.signature, "base64url")),
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	const requested = sampleTime(entry.requestedAt);
	const completed = sampleTime(entry.completedAt);
	assert(requested >= sampleTime(sample.issuedAt) && completed <= sampleTime(sample.expiresAt) &&
		completed >= requested && completed - requested <= 5000,
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	return requested;
}

export async function initiatePreviewOperatorSample({ slot, sample, user, key, address, probe = probePreviewPlatformHealth, now = Date.now }: {
	slot: string; sample: Sample; user: string; key: Buffer; address: string; probe?: typeof probePreviewPlatformHealth;
	now?: () => number;
}): Promise<OperatorInitiation> {
	assert(sample.kind === "operator" && sample.operator && browserOperatorKeyIdentity(previewSlot(slot), key) === user &&
		sample.requestPath === previewSamplingRequestPath(sample.token) && now() < sampleTime(sample.expiresAt),
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	const receipt = await probe({ origin: sample.origin, token: sample.token, family: sample.family, address });
	const entry = {
		subject: sample.operator, user, token: sample.token, run: sample.run, attempt: sample.attempt,
		origin: sample.origin, family: sample.family, requestPath: sample.requestPath,
		requestedAt: receipt.requestedAt, completedAt: receipt.completedAt,
	};
	return { ...entry, signature: sign("sha256", operatorPayload(entry), key).toString("base64url") };
}

function observedAddress(value: string, family: AddressFamily): string {
	assert(isIP(value) === family, matchInvalid);
	if (family === 4) return value + "/32";
	const canonical = new URL("http://[" + value + "]/").hostname.slice(1, -1);
	assert(!canonical.startsWith("::ffff:"), matchInvalid);
	return canonical + "/128";
}

export function reconcilePreviewSourceSamples({ target, samples, controller, operator, now, route }: {
	target: Target;
	samples: readonly Sample[];
	controller: { uid: string; truncated: boolean; bytes: string };
	operator: Parameters<typeof assertOperator>[1];
	now: Date;
	route?: Route;
}) {
	const hostname = previewSamplingOrigin(target.origin).hostname;
	assert(controller.uid && controller.uid === target.controllerPodUid && !controller.truncated &&
		Buffer.byteLength(controller.bytes) <= maxLogBytes && controller.bytes.endsWith("\n"),
		"PREVIEW_SOURCE_LOG_INVALID");
	assert(samples.length <= 12 && new Set(samples.map(sample => sample.token)).size === samples.length,
		"PREVIEW_SOURCE_BINDING_INVALID");
	const lines = controller.bytes.trimEnd().split("\n").flatMap(line => {
		if (route) {
			const entry = defaultAccessStart.exec(line)?.groups;
			if (!entry) return [];
			assert(line.length <= 8192, matchInvalid);
			return [entry];
		}
		try { return [JSON.parse(line)]; } catch { throw new Error("PREVIEW_SOURCE_LOG_INVALID"); }
	});
	const observed = samples.map(sample => {
		assert(tokenPattern.test(sample.token) && sample.run === target.run &&
			sample.attempt === target.attempt && sample.origin === target.origin &&
			sample.requestPath === previewSamplingRequestPath(sample.token), "PREVIEW_SOURCE_BINDING_INVALID");
		const start = sampleTime(sample.issuedAt);
		const expires = sampleTime(sample.expiresAt);
		assert(expires - start === maxSampleAge && now.getTime() >= start && now.getTime() <= expires, matchInvalid);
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
		if (sample.kind === "operator") {
			assert(Math.abs(time - assertOperator(sample, operator)) <= 5_000, "PREVIEW_SOURCE_OPERATOR_INVALID");
		}
		return { kind: sample.kind, family: sample.family, address: observedAddress(route ? line.remote : line.remote_addr, sample.family) };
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
		sandboxCidrs: [...new Set(observed.filter(entry => entry.kind === "sandbox").map(entry => entry.address))],
		operatorCidrs: [...new Set(observed.filter(entry => entry.kind === "runner" || entry.kind === "operator").map(entry => entry.address))],
	};
}

export function reconcileProtectedPreviewSourceRun({ slot, run, attempt, logParts, operator, pod, kube, now }: {
	slot: string; run: string; attempt: string; logParts: number; operator: readonly OperatorInitiation[];
	pod: string; kube: Kube; now: Date;
}) {
	assert(/^[1-9]\d{0,15}$/u.test(run) && /^[1-9]\d{0,8}$/u.test(attempt) &&
		Number.isSafeInteger(logParts) && logParts > 0 && logParts <= 4 &&
		/^[a-z0-9][a-z0-9.-]{0,252}$/u.test(pod), "PREVIEW_SOURCE_BINDING_INVALID");
	const selected = previewSlot(slot);
	const namespace = previewNamespace(selected);
	const logNamespace = namespace + "-logs";
	const records: any[] = [];
	const log = Buffer.concat(Array.from({ length: logParts }, (_, index) => {
		const name = "preview-log-" + run + "-" + attempt + "-" + (index + 1);
		const item = JSON.parse(kube(["get", "secret", name, "-n", logNamespace, "-o", "json"]));
		assert(item.kind === "Secret" && item.immutable === true && item.metadata?.name === name &&
			item.metadata.namespace === logNamespace && item.metadata.uid &&
			item.metadata.labels?.["agent-infra.agora.io/preview-log"] === selected, "PREVIEW_SOURCE_LOG_INVALID");
		return gunzipSync(Buffer.from(item.data?.["output.log.gz"] ?? "", "base64"), { maxOutputLength: maxLogBytes });
	})).toString("utf8");
	for (const row of log.split("\n")) {
		if (row.startsWith("{\"phase\":")) records.push(JSON.parse(row));
	}
	const one = (phase: string) => {
		const values = records.filter(entry => entry.phase === phase);
		assert(values.length === 1, "PREVIEW_SOURCE_BINDING_INVALID");
		return values[0];
	};
	const binding = one("sampling-binding");
	const completed = one("sampling-awaiting-controller-reconciliation");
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
	for (const sample of samples) {
		if (sample.kind !== "sandbox" && sample.kind !== "runner") continue;
		const phase = sample.kind === "sandbox" ? "placement-terminal" : "runner-terminal";
		const matches = records.filter(entry => entry.phase === phase && entry.token === sample.token);
		assert(matches.length === 1 && (sample.kind === "runner" ? matches[0].status === 200 :
			matches[0].status === "Succeeded" && matches[0].template === sample.template &&
			records.some(entry => entry.phase === "placement-cleaned" && entry.name === matches[0].name)),
			"PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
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
		return { uid: observed.metadata.uid, containerId: container.containerID, restartCount: container.restartCount,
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
	assert(now.getTime() - earliest <= maxSampleAge && earliest <= now.getTime(), matchInvalid);
	let remaining = maxLogBytes;
	const chunks = [];
	const controllerUids = [];
	for (const name of pods) {
		const before = currentPod(name);
		assert(before.configUid === current.configUid && before.ingressClassUid === current.ingressClassUid, "PREVIEW_SOURCE_LOG_INVALID");
		const bytes = kube(["logs", name, "-n", binding.controllerNamespace, "-c", "controller", "--timestamps=true",
			"--since-time=" + new Date(earliest).toISOString(), "--limit-bytes=" + (remaining + 1)]);
		const after = currentPod(name);
		remaining -= Buffer.byteLength(bytes);
		assert(isDeepStrictEqual(before, after) && remaining > 0 && (!bytes || bytes.endsWith("\n")), "PREVIEW_SOURCE_LOG_INVALID");
		chunks.push(bytes);
		controllerUids.push(before.uid);
	}
	assert(isDeepStrictEqual(listPods(), pods) && isDeepStrictEqual(currentPod(pod), current), "PREVIEW_SOURCE_LOG_INVALID");
	const bytes = chunks.join("");
	checkRoute();
	const target = { run, attempt, origin: binding.origin, controllerPodUid: current.uid };
	const candidate = reconcilePreviewSourceSamples({ target, samples, operator: { identity: binding.operatorIdentity, initiations: operator }, now, route,
		controller: { uid: current.uid, truncated: Buffer.byteLength(bytes) >= maxLogBytes, bytes } });
	return {
		kind: "preview-browser-source-observations",
		slot: selected, namespaceUid: binding.namespaceUid, installationId: binding.installationId,
		run, attempt, source: binding.sourceSha, executor: binding.executor, origin: target.origin, controllerPodUid: current.uid,
		controllerImageId: current.imageID, controllerConfigUid: current.configUid, controllerUids, route,
		verifiedAt: now.toISOString(), validUntil: new Date(Math.min(...samples.map(sample => sampleTime(sample.expiresAt)))).toISOString(),
		...candidate,
	};
}

if (import.meta.main) {
	try {
		if (process.argv[2] === "operator") {
			const [slot, challengeFile, directory, output] = process.argv.slice(3);
			assert(process.argv.length === 7 && [challengeFile, directory, output].every(path => path && isAbsolute(path)),
				"PREVIEW_SOURCE_OPERATOR_INVALID");
			const { samples, user } = await privateJson(challengeFile!);
			assert(Array.isArray(samples) && samples.length > 0 && samples.length <= 2, "PREVIEW_SOURCE_OPERATOR_INVALID");
			const key = await readReservedBrowserOperatorKey(directory!);
			const file = openSync(output!, "wx", 0o600);
			try {
				const receipts = [];
				for (const { address, ...sample } of samples)
					receipts.push(await initiatePreviewOperatorSample({ slot: slot!, sample, address, user, key }));
				writeFileSync(file, JSON.stringify(receipts) + "\n");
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
				logParts: Number(parts), pod: controllerPod!, operator, kube, now: new Date() });
			writeFileSync(output!, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
		}
	} catch (error) {
		const code = error instanceof Error && /^PREVIEW_SOURCE_[A-Z_]+$/u.test(error.message) ? error.message : matchInvalid;
		process.stderr.write(code + "\n");
		process.exitCode = 1;
	}
}
