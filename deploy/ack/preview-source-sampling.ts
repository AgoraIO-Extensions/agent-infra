import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { gunzipSync } from "node:zlib";
import { privateBytes, privateJson } from "./private-input.ts";
import { previewSamplingOrigin, previewSamplingRequestPath } from "./preview-source-probe.ts";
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

type OperatorEvidence = {
	subject: string;
	testAuthorized: boolean;
	initiations: readonly {
		subject: string;
		token: string;
		run: string;
		attempt: string;
		origin: string;
		requestPath: string;
		requestedAt: string;
	}[];
};
type Kube = (args: string[]) => string;

const tokenPattern = /^[a-f0-9]{64}$/u;
const maxSampleAge = 15 * 60_000;
const maxLogBytes = 512 * 1024;
const matchInvalid = "PREVIEW_SOURCE_LOG_MATCH_INVALID";

function observedLogTime(value: string): number {
	assert(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:\d\d)$/u.test(value), matchInvalid);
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

function assertOperator(sample: Sample & { kind: "operator" }, evidence: OperatorEvidence) {
	assert(Array.isArray(evidence.initiations) && evidence.initiations.length > 0 && evidence.initiations.length <= 2,
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	const matches = evidence.initiations.filter(entry => entry?.token === sample.token);
	const [entry] = matches;
	assert(matches.length === 1 && entry && evidence.testAuthorized === true &&
		evidence.subject === sample.operator && entry.subject === sample.operator &&
		entry.token === sample.token && entry.run === sample.run && entry.attempt === sample.attempt &&
		entry.origin === sample.origin && entry.requestPath === sample.requestPath, "PREVIEW_SOURCE_OPERATOR_INVALID");
	const requested = sampleTime(entry.requestedAt);
	assert(requested >= sampleTime(sample.issuedAt) && requested <= sampleTime(sample.expiresAt),
		"PREVIEW_SOURCE_OPERATOR_INVALID");
	return requested;
}

function observedAddress(value: string, family: AddressFamily): string {
	assert(isIP(value) === family, matchInvalid);
	if (family === 4) return value + "/32";
	const canonical = new URL("http://[" + value + "]/").hostname.slice(1, -1);
	assert(!canonical.startsWith("::ffff:"), matchInvalid);
	return canonical + "/128";
}

export function reconcilePreviewSourceSamples({ target, samples, controller, operator, now }: {
	target: Target;
	samples: readonly Sample[];
	controller: { uid: string; truncated: boolean; bytes: string };
	operator: OperatorEvidence;
	now: Date;
}) {
	const hostname = previewSamplingOrigin(target.origin).hostname;
	assert(controller.uid && controller.uid === target.controllerPodUid && !controller.truncated &&
		Buffer.byteLength(controller.bytes) <= maxLogBytes && controller.bytes.endsWith("\n"),
		"PREVIEW_SOURCE_LOG_INVALID");
	assert(samples.length <= 12 && new Set(samples.map(sample => sample.token)).size === samples.length,
		"PREVIEW_SOURCE_BINDING_INVALID");
	const lines = controller.bytes.trimEnd().split("\n").map(line => {
		try { return JSON.parse(line); } catch { throw new Error("PREVIEW_SOURCE_LOG_INVALID"); }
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
		assert(line.host === hostname && (line.status === 200 || line.status === "200") &&
			new RegExp("^GET " + sample.requestPath.replace("?", "\\?") + " HTTP/(?:1\\.[01]|2(?:\\.0)?|3(?:\\.0)?)$", "u").test(line.request),
			matchInvalid);
		const time = observedLogTime(line.time);
		assert(time >= Math.floor(start / 1000) * 1000 && time <= expires && time <= now.getTime(), matchInvalid);
		if (sample.kind === "operator") {
			assert(Math.abs(time - assertOperator(sample, operator)) <= 5_000, "PREVIEW_SOURCE_OPERATOR_INVALID");
		}
		return { kind: sample.kind, family: sample.family, address: observedAddress(line.remote_addr, sample.family) };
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
	slot: string; run: string; attempt: string; logParts: number; operator: OperatorEvidence;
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
		/^[a-z0-9][a-z0-9-]{0,62}$/u.test(binding.controllerNamespace), "PREVIEW_SOURCE_BINDING_INVALID");
	const samples: Sample[] = records.filter(entry => entry.phase === "sample-challenge").map(entry => entry.binding);
	assert(samples.length > 0, "PREVIEW_SOURCE_BINDING_INVALID");
	for (const sample of samples) {
		if (sample.kind !== "sandbox" && sample.kind !== "runner") continue;
		const phase = sample.kind === "sandbox" ? "placement-terminal" : "runner-terminal";
		const matches = records.filter(entry => entry.phase === phase && entry.token === sample.token);
		assert(matches.length === 1 && (sample.kind === "runner" ? matches[0].status === 200 :
			matches[0].status === "Succeeded" && matches[0].template === sample.template &&
			records.some(entry => entry.phase === "placement-cleaned" && entry.name === matches[0].name)),
			"PREVIEW_SOURCE_OPERATION_UNCONFIRMED");
	}
	const currentPod = () => {
		const observed = JSON.parse(kube(["get", "pod", pod, "-n", binding.controllerNamespace, "-o", "json"]));
		assert(observed.metadata?.name === pod && observed.metadata.namespace === binding.controllerNamespace &&
			observed.metadata.uid && !observed.metadata.deletionTimestamp &&
			observed.metadata.labels?.["app.kubernetes.io/name"] === "ingress-nginx" &&
			observed.status?.containerStatuses?.some((entry: any) => entry.name === "controller" && entry.ready),
			"PREVIEW_SOURCE_LOG_INVALID");
		const container = observed.status.containerStatuses.find((entry: any) => entry.name === "controller");
		return { uid: observed.metadata.uid, containerId: container.containerID, restartCount: container.restartCount };
	};
	const current = currentPod();
	const earliest = Math.min(...samples.map(sample => sampleTime(sample.issuedAt)));
	assert(now.getTime() - earliest <= maxSampleAge && earliest <= now.getTime(), matchInvalid);
	const bytes = kube(["logs", pod, "-n", binding.controllerNamespace, "-c", "controller",
		"--since-time=" + new Date(earliest).toISOString(), "--limit-bytes=" + (maxLogBytes + 1)]);
	const after = currentPod();
	assert(current.uid === after.uid && current.containerId === after.containerId && current.restartCount === after.restartCount,
		"PREVIEW_SOURCE_LOG_INVALID");
	const target = { run, attempt, origin: binding.origin, controllerPodUid: current.uid };
	const candidate = reconcilePreviewSourceSamples({ target, samples, operator, now,
		controller: { uid: current.uid, truncated: Buffer.byteLength(bytes) >= maxLogBytes, bytes } });
	return {
		kind: "preview-browser-source-observations",
		slot: selected, namespaceUid: binding.namespaceUid, installationId: binding.installationId,
		run, attempt, source: binding.sourceSha, executor: binding.executor, origin: target.origin, controllerPodUid: current.uid,
		verifiedAt: now.toISOString(), validUntil: new Date(Math.min(...samples.map(sample => sampleTime(sample.expiresAt)))).toISOString(),
		...candidate,
	};
}

if (import.meta.main) {
	try {
		const [slot, run, attempt, parts, kubeconfig, controllerPod, operatorFile, output] = process.argv.slice(2);
		assert(process.argv.length === 10 && [kubeconfig, operatorFile, output].every(path => path && isAbsolute(path)),
			"PREVIEW_SOURCE_BINDING_INVALID");
		await privateBytes(kubeconfig!);
		const operator = await privateJson(operatorFile!) as OperatorEvidence;
		const kube: Kube = args => execFileSync("kubectl", ["--kubeconfig", kubeconfig!, "--request-timeout=10s", ...args],
			{ encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
		const receipt = reconcileProtectedPreviewSourceRun({ slot: slot!, run: run!, attempt: attempt!,
			logParts: Number(parts), pod: controllerPod!, operator, kube, now: new Date() });
		writeFileSync(output!, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
	} catch (error) {
		const code = error instanceof Error && /^PREVIEW_SOURCE_[A-Z_]+$/u.test(error.message) ? error.message : matchInvalid;
		process.stderr.write(code + "\n");
		process.exitCode = 1;
	}
}
