import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parse, parseAllDocuments } from "yaml";
import { requiredInputs } from "./bootstrap-inputs.ts";
import { configurationMount } from "./configuration-source-preflight.ts";
import { renderedHash } from "./isolated-publication-assembly.ts";
import { verifyManagedReleaseObjects } from "./isolated-publication-drift.ts";
import { candidateReceiptName, recoveryAdoptionAttemptKey } from "./isolated-recovery-candidate.ts";
import { admittedSessionComputes, observedSessionComputes } from "./networkpolicy-enforcement.mjs";
import { blockedOutcomes, cleanup, loadRun, probeLabelKeysV1, probeOutcomes, probeSteps } from "./networkpolicy-probe.mjs";

const namespace = "ack-community-m1-4405";
const release = "ack4519-d215";
const slotName = "ack4405-core-drain";
const ownerLabel = "agent-infra.agora.io/bootstrap-id";
const sourcePattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const operationPattern = /^[1-9][0-9]*\/[1-9][0-9]*$/u;
const namePattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
const apiNamespace = "PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE";
const trialSdkImage = "AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE";
const retainedSdkImage = "AGENT_INFRA_SIG_CORE_RETAINED_SDK_IMAGE";
const computeAdmission = namespace + "-session-network-compute";
const admissionObjects = [
	"ValidatingAdmissionPolicy/" + computeAdmission,
	"ValidatingAdmissionPolicyBinding/" + computeAdmission,
];

type Resource = Record<string, any>;
type Variable = { name: string; value?: string; valueFrom?: unknown };
type Kubernetes = (args: string[], input?: string, timeout?: number) => string;
type ReadRelease = (revision: number) => { secret: Resource; record: Resource; status: string; digest: string };
type Command = (binary: string, args: string[], options?: {
	env?: NodeJS.ProcessEnv; input?: string; timeout?: number;
}) => string;
type Executor = { source: string; tree: string; operation: string };
type Target = { namespace: string; namespaceUid: string; clusterUid: string; installationId: string };
type Supply = { schemaVersion: 1; revision: number; releaseUid: string; releaseSha256: string };
type Authority = { target: Target; stamp: string; supply: Supply };
type Adoption = { sdkImage: string; probeImage: string; probePullSecret?: string; appSource: string; pvc: { name: string; uid: string } };

const hash = (bytes: string) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const digestOf = (value: unknown) => hash(JSON.stringify(value));
const decode = (bytes: string) => JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const activePublication = new Set(["active", "partial", "completed"]);
export function assertCoreDrainPublication(status: string) {
	assert(activePublication.has(status), "ACK_4405_DRAIN_PUBLICATION_NOT_ACTIVE");
}

export function coreDrainCatalogReader(bytes: Buffer, get: (...args: string[]) => Resource, kube: Kubernetes): Kubernetes {
	const binding = JSON.parse(bytes.toString("utf8"));
	requireDrain(binding?.schemaVersion === 1 && Object.keys(binding).length === 3 &&
		typeof binding.podName === "string" && /^agent-infra-api-[a-z0-9]+-[a-z0-9]+$/u.test(binding.podName) &&
		typeof binding.podUid === "string" && binding.podUid, "CATALOG_POD_BINDING");
	const owner = (value: Resource, kind: string) =>
		value.metadata?.ownerReferences?.find((ref: Resource) => ref.kind === kind && ref.controller === true);
	const bindingOf = () => {
		const api = get("deployment", "agent-infra-api");
		const pod = get("pod", binding.podName);
		const rsOwner = owner(pod, "ReplicaSet");
		requireDrain(api.metadata?.namespace === namespace && api.metadata.name === "agent-infra-api" &&
			api.metadata.annotations?.["meta.helm.sh/release-name"] === release &&
			api.metadata.annotations?.["meta.helm.sh/release-namespace"] === namespace &&
			pod.metadata?.namespace === namespace && pod.metadata.name === binding.podName && pod.metadata.uid === binding.podUid &&
			/^agent-infra-api-[a-z0-9]+$/u.test(rsOwner?.name) && binding.podName.startsWith(rsOwner.name + "-"), "CATALOG_POD_BINDING");
		const rs = get("replicaset", rsOwner.name);
		const deploymentOwner = owner(rs, "Deployment");
		requireDrain(rs.metadata?.namespace === namespace && rs.metadata.name === rsOwner.name && rs.metadata.uid === rsOwner.uid &&
			deploymentOwner?.name === api.metadata.name && deploymentOwner.uid === api.metadata.uid, "CATALOG_POD_BINDING");
		const container = (spec: Resource) => spec?.containers?.find((item: Resource) => item.name === "platform-api");
		const mount = (value: Resource) => value?.volumeMounts?.find((item: Resource) => item.name === "template-publication");
		const deploymentSpec = api.spec?.template?.spec;
		const desired = container(deploymentSpec);
		const serving = container(pod.spec);
		const volume = (spec: Resource) => spec.volumes?.find((item: Resource) => item.name === "template-publication");
		const runtime = pod.status?.containerStatuses?.find((item: Resource) => item.name === "platform-api");
		requireDrain(pod.status?.phase === "Running" && runtime?.ready === true && runtime.state?.running &&
			runtime.containerID && serving?.image && serving.image === desired?.image &&
			mount(serving)?.readOnly === true && isDeepStrictEqual(mount(serving), mount(desired)) &&
			volume(pod.spec) && isDeepStrictEqual(volume(pod.spec), volume(deploymentSpec)) &&
			isDeepStrictEqual(configurationMount(pod.spec, "api"), configurationMount(deploymentSpec, "api")), "CATALOG_POD_BINDING");
		return [api, rs, pod].map(stamp).concat([[runtime.containerID]]);
	};
	return (args, input, timeout) => {
		if (args[0] === "-n" && args[1] === namespace && args[2] === "get")
			return kube(args, input, timeout);
		const expected = ["-n", namespace, "exec", "-i", "deployment/agent-infra-api", "-c", "platform-api",
			"--", "node", "--input-type=module-typescript", "-", "status"];
		requireDrain(isDeepStrictEqual(args.slice(0, -1), expected) && typeof input === "string", "CATALOG_EXEC_SCOPE");
		const before = bindingOf();
		let result: string;
		try {
			result = kube(args.map((part, index) => index === 4 ? "pod/" + binding.podName : part), input, timeout);
		} catch {
			throw new CoreDrainError("ACK_4405_DRAIN_CATALOG_POD_READ_UNAVAILABLE");
		}
		requireDrain(isDeepStrictEqual(bindingOf(), before), "CATALOG_POD_BINDING");
		return result;
	};
}

class CoreDrainError extends Error {}
function requireDrain(value: unknown, code: string): asserts value {
	if (!value) throw new CoreDrainError("ACK_4405_DRAIN_" + code);
}

function stamp(object: Resource) {
	const meta = object.metadata;
	requireDrain(meta?.uid && meta?.resourceVersion && !meta.deletionTimestamp, "RESOURCE_IDENTITY");
	return [objectKey(object), meta.uid, meta.resourceVersion];
}

function sourceIdentity(source: string, tree: string): Omit<Executor, "operation"> {
	requireDrain(sourcePattern.test(source) && sourcePattern.test(tree), "EXECUTOR_SOURCE");
	return { source, tree };
}

function objects(manifest: string): Resource[] {
	return parseAllDocuments(manifest).map((doc) => {
		assert(!doc.errors.length, "ACK_4405_DRAIN_MANIFEST_INVALID");
		return doc.toJSON();
	}).filter(Boolean);
}

const objectKey = (item: Resource) => `${item.kind}/${item.metadata.name}`;
const indexObjects = (inventory: Resource[]) => {
	const indexed = new Map(inventory.map(item => [objectKey(item), item]));
	assert(indexed.size === inventory.length, "ACK_4405_DRAIN_MANIFEST_INVALID");
	return indexed;
};

function deploymentEnv(inventory: Map<string, Resource>, component: string): Variable[] {
	const containers = inventory.get("Deployment/agent-infra-" + component)?.spec?.template?.spec?.containers;
	const selected = containers?.filter((item: Resource) => item.name === "platform-" + component);
	assert(selected?.length === 1 && Array.isArray(selected[0].env) && !selected[0].envFrom?.length,
		"ACK_4405_DRAIN_MANIFEST_INVALID");
	return selected[0].env;
}

export function validateCoreDrainManifest(previous: string, desired: string, sdkImage: string) {
	const expected = indexObjects(objects(previous));
	const next = objects(desired);
	const observed = indexObjects(next);
	const api = deploymentEnv(expected, "api");
	const worker = deploymentEnv(expected, "worker");
	const routes = api.filter(item => item.name === apiNamespace);
	const image = worker.filter(item => item.name === trialSdkImage || item.name === retainedSdkImage);
	assert(isDeepStrictEqual(routes, [{ name: apiNamespace, value: namespace }]),
		"ACK_4405_DRAIN_NEW_ROUTING_MISMATCH");
	assert(isDeepStrictEqual(image, [{ name: trialSdkImage, value: sdkImage }]),
		"ACK_4405_DRAIN_RETAINED_IMAGE_MISMATCH");
	api.splice(api.indexOf(routes[0]!), 1);
	image[0]!.name = retainedSdkImage;
	assert(admissionObjects.every(key => !expected.has(key) && observed.has(key)) &&
		isDeepStrictEqual(admittedSessionComputes(next, namespace), ["eci"]), "ACK_4405_DRAIN_COMPUTE_ADMISSION_MISMATCH");
	for (const key of admissionObjects) observed.delete(key);
	assert(isDeepStrictEqual(observed, expected), "ACK_4405_DRAIN_MANIFEST_DRIFT");
	return admissionObjects;
}

// The release may contain a chart overlay distinct from the application source.
// Use the exact stored template/file bytes and typed stored chart defaults.
function restoreInstalledChart(chart: Resource, directory: string) {
	requireDrain(chart?.metadata?.name === "agent-infra-ack" && !chart.metadata.dependencies?.length &&
		!chart.dependencies?.length && chart.values && Array.isArray(chart.templates) && Array.isArray(chart.files) &&
		typeof chart.schema === "string", "STORED_CHART_INVALID");
	const files = new Map<string, string | Buffer>([
		["Chart.yaml", JSON.stringify(chart.metadata)],
		["values.yaml", JSON.stringify(chart.values)],
		["values.schema.json", Buffer.from(chart.schema, "base64")],
	]);
	for (const entry of [...chart.templates, ...chart.files]) {
		requireDrain(typeof entry.name === "string" && /^(?:templates\/(?:tests\/)?|files\/)[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u.test(entry.name) &&
			!files.has(entry.name) && typeof entry.data === "string", "STORED_CHART_INVALID");
		const bytes = Buffer.from(entry.data, "base64");
		requireDrain(bytes.toString("base64") === entry.data, "STORED_CHART_INVALID");
		files.set(entry.name, bytes);
	}
	mkdirSync(directory, { mode: 0o700 });
	for (const [name, bytes] of files) {
		const path = join(directory, name);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
	}
}

function chartDigest(chart: Resource) {
	const ordered = (files: Resource[]) => files.slice().sort((a, b) => a.name.localeCompare(b.name));
	return digestOf({ ...chart, templates: ordered(chart.templates), files: ordered(chart.files) });
}

const releaseContentDigest = (record: Resource) =>
	digestOf([chartDigest(record.chart), renderedHash(record.manifest), record.config]);

const probeKinds: Record<string, string> = {
	deployment: "/apis/apps/v1", networkpolicy: "/apis/networking.k8s.io/v1", pod: "/api/v1",
};

function readSlot(kube: Kubernetes, target: Target) {
	const slot = JSON.parse(kube(["get", "secret", slotName, "-o", "json"]));
	stamp(slot);
	requireDrain(slot.kind === "Secret" && slot.type === "Opaque" && slot.immutable !== true &&
		slot.metadata.name === slotName && slot.metadata.namespace === namespace &&
		slot.metadata.labels?.[ownerLabel] === target.installationId &&
		Object.keys(slot.data ?? {}).every(key => key === "operation.json" || key === "approval.json"), "SLOT_INVALID");
	return slot;
}

function updateSlot(kube: Kubernetes, directory: string, target: Target, slot: Resource, value: Resource) {
	const bytes = encode(value);
	requireDrain(bytes.length < 900_000, "RECEIPT_TOO_LARGE");
	const data = { ...slot.data, "operation.json": bytes };
	const patchFile = join(directory, `drain-patch-${value.state}${value.probeResult ? "-result" : ""}.json`);
	writeFileSync(patchFile, JSON.stringify([
		{ op: "test", path: "/metadata/uid", value: slot.metadata.uid },
		{ op: "test", path: "/metadata/resourceVersion", value: slot.metadata.resourceVersion },
		{ op: "add", path: "/data", value: data },
	]), { mode: 0o600, flag: "wx" });
	try {
		kube(["patch", "secret", slotName, "--type=json", "--patch-file", patchFile, "-o", "name"]);
	} catch {
		// Only the subsequent read can resolve a lost response.
	}
	const observed = readSlot(kube, target);
	requireDrain(observed.metadata.uid === slot.metadata.uid && isDeepStrictEqual(observed.data, data), "RECEIPT_UNCONFIRMED");
	return observed;
}

function probeInventory(kube: Kubernetes, runId: string) {
	requireDrain(/^[a-f0-9]{12}$/u.test(runId), "PROBE_ID_INVALID");
	return ["deployments", "replicasets", "pods", "networkpolicies"].flatMap(kind => {
		const result = JSON.parse(kube(["get", kind, "-l", `${probeLabelKeysV1.run}=${runId}`, "-o", "json"]));
		requireDrain(Array.isArray(result.items), "PROBE_INVENTORY_UNKNOWN");
		return result.items as Resource[];
	});
}

type ProbeMeasurement = {
	networkPolicy: "unknown" | "failed" | "passed";
	code: string;
	step?: string;
	nodeIndex?: number;
	samples?: { at: string; outcome: string }[];
};
type ProbeResult = ProbeMeasurement & { cleanup: "confirmed" | "unconfirmed" };

function probeFailure(dir: string, code: string, node?: { index: number; step: string }): ProbeMeasurement {
	if (!node || !["PROBE_NOT_CONNECTED", "PROBE_NOT_BLOCKED"].includes(code))
		return { networkPolicy: "unknown", code };
	try {
		const { failed } = JSON.parse(readFileSync(join(dir, "results", `n${node.index}.json`), "utf8"));
		const samples: ProbeMeasurement["samples"] = failed?.samples;
		if (failed?.code === code && failed.step === node.step && Array.isArray(samples) &&
			samples.length && samples.every(sample => Number.isFinite(Date.parse(sample?.at)) && probeOutcomes.has(sample?.outcome))) {
			const observedFailure = (outcome: string) => code === "PROBE_NOT_CONNECTED"
				? blockedOutcomes.has(outcome)
				: outcome === "connected";
			const observed = failed.targetVerified === true && samples.some(sample => observedFailure(sample.outcome));
			return { networkPolicy: observed ? "failed" : "unknown",
				code, step: node.step, nodeIndex: node.index, samples };
		}
	} catch {
		// A missing or unreadable result cannot establish actual network behavior.
	}
	return { networkPolicy: "unknown", code };
}

function probeEvidence({ kube, run, directory, env, executor, image, pullSecret, report, start, finish }: {
	kube: Kubernetes; run: Command; directory: string; env: NodeJS.ProcessEnv; executor: Executor;
	image: string; pullSecret?: string; report: (facts: Resource) => void; start: (runId: string) => void;
	finish: (result: ProbeResult) => void;
}) {
	const dir = join(directory, "network-probes");
	const runId = digestOf([executor, namespace]).slice(7, 19);
	let measurement: ProbeMeasurement = { networkPolicy: "unknown", code: "PROBE_UNCONFIRMED" };
	const probe = (command: string, options: string[] = [], node?: { index: number; step: string }) => {
		try {
			return JSON.parse(run(process.execPath, [
				fileURLToPath(new URL("./networkpolicy-probe.mjs", import.meta.url)), command, "--dir", dir, ...options,
			], { env: { ...env, NP_PROBE_IMAGE: image, NP_PROBE_PULL_SECRET: pullSecret ?? "" }, timeout: 170_000 }));
		} catch (error) {
			measurement = probeFailure(dir, safeChildError(error, "networkpolicy-probe") ?? "PROBE_UNCONFIRMED", node);
			if (command === "render") report(measurement);
			throw new CoreDrainError("ACK_4405_DRAIN_PROBE_UNCONFIRMED");
		}
	};
	probe("render", ["--run-id", runId]);
	const plan = loadRun(dir, namespace);
	requireDrain(plan.runId === runId && !plan.computes && plan.nodes.length > 0, "PROBE_SCOPE_INVALID");
	requireDrain(probeInventory(kube, runId).length === 0, "PROBE_SCOPE_OCCUPIED");
	start(runId);
	const created = new Map<string, string>();
	const checkPod = (spec: Resource) => {
		requireDrain(spec?.automountServiceAccountToken === false && !spec.volumes?.length &&
			!spec.initContainers?.length && spec.containers?.length === 1 &&
			spec.containers[0]?.name === "probe" && spec.containers[0]?.image === image, "PROBE_SCOPE_INVALID");
	};
	const get = (kind: string, name: string) => {
		const raw = kube(["get", kind, name, "--ignore-not-found", "-o", "json"]);
		return raw.trim() ? JSON.parse(raw) : undefined;
	};
	const deleteOwn = (kind: string, name: string) => {
		const item = get(kind, name);
		const uid = created.get(name);
		requireDrain(uid && item?.metadata.uid === uid && item.metadata.namespace === namespace &&
			item.metadata.labels?.[probeLabelKeysV1.run] === runId, "PROBE_OWNERSHIP_CHANGED");
		kube(["delete", "--raw", `${probeKinds[kind]}/namespaces/${namespace}/${kind === "networkpolicy" ? "networkpolicies" : kind + "s"}/${name}`, "-f", "-"],
			JSON.stringify({ kind: "DeleteOptions", apiVersion: "v1", propagationPolicy: "Foreground",
				preconditions: { uid, resourceVersion: item.metadata.resourceVersion } }));
		if (get(kind, name)?.metadata.uid === uid)
			kube(["wait", "--for=delete", `${kind}/${name}`, "--timeout=240s"], undefined, 250_000);
		requireDrain(!get(kind, name), "PROBE_DELETE_UNCONFIRMED");
		created.delete(name);
	};
	try {
		for (const entry of plan.nodes) {
			const create = (key: string, file: string) => {
				const manifest = readFileSync(join(dir, "manifests", `n${entry.index}`, file), "utf8");
				const wanted = parse(manifest);
				requireDrain(wanted.metadata.name === entry.names[key] && wanted.metadata.namespace === namespace &&
					wanted.metadata.labels?.[probeLabelKeysV1.run] === runId &&
					!JSON.stringify(wanted.spec).includes("persistentVolumeClaim"), "PROBE_SCOPE_INVALID");
				const live = JSON.parse(kube(["create", "-f", "-", "-o", "json"], manifest));
				const [, uid] = stamp(live);
				requireDrain(live.kind === wanted.kind && live.metadata.name === wanted.metadata.name &&
					live.metadata.namespace === namespace && live.metadata.labels?.[probeLabelKeysV1.run] === runId, "PROBE_OWNERSHIP_CHANGED");
				created.set(live.metadata.name, uid);
				if (live.kind === "Deployment") checkPod(live.spec?.template?.spec);
				if (live.kind === "Pod") checkPod(live.spec);
			};
			create("original", "policy-original.yaml");
			create("target", "target.deployment.yaml");
			create("sourceWorker", "source-worker.pod.yaml");
			create("sourceOther", "source-other.pod.yaml");
			kube(["rollout", "status", `deployment/${entry.names.target}`, "--timeout=180s"], undefined, 190_000);
			kube(["wait", "--for=condition=Ready", `pod/${entry.names.sourceWorker}`, `pod/${entry.names.sourceOther}`, "--timeout=180s"], undefined, 190_000);
			const target = JSON.parse(kube(["get", "pods", "-l", `${entry.agentSelector.key}=${entry.agentSelector.value}`, "-o", "json"]));
			requireDrain(target.items?.length === 1, "PROBE_TARGET_UNKNOWN");
			checkPod(target.items[0].spec);
			for (const step of probeSteps) {
				if (step === "deny") {
					create("deny", "policy-deny.yaml");
					deleteOwn("networkpolicy", entry.names.original);
				}
				if (step === "recovery") {
					create("original", "policy-original.yaml");
					deleteOwn("networkpolicy", entry.names.deny);
				}
				probe("probe", ["--node", String(entry.index), "--step", step], { index: entry.index, step });
			}
		}
		const result = probe("assemble");
		requireDrain(result.status === "assembled" && result.gate === "passed", "EVIDENCE_UNKNOWN");
		const bytes = readFileSync(join(dir, "evidence.json"), "utf8");
		requireDrain("sha256:" + result.evidenceSha256 === hash(bytes), "EVIDENCE_UNKNOWN");
		measurement = { networkPolicy: "passed", code: "PROBE_ASSEMBLED" };
		return { bytes, expiresAt: result.expiresAt as string };
	} finally {
		let cleanupState: ProbeResult["cleanup"] = "confirmed";
		try {
			cleanup({ dir, namespace, kubectl: (args: string[]) => {
				if (args[0] !== "delete") return kube(args);
				deleteOwn(args[1]!, args[2]!);
				return "";
			} });
		} catch {
			cleanupState = "unconfirmed";
		}
		finish({ ...measurement, cleanup: cleanupState });
		if (cleanupState === "unconfirmed") {
			throw new CoreDrainError("ACK_4405_DRAIN_PROBE_CLEANUP_UNCONFIRMED");
		}
	}
}

function reportProbe(result?: ProbeResult) {
	const networkPolicy = result && ["unknown", "failed", "passed"].includes(result.networkPolicy) ? result.networkPolicy : "unknown";
	return {
		status: networkPolicy === "failed" ? "probe-failed" : "probe-unconfirmed",
		networkPolicy, cleanup: result?.cleanup === "confirmed" ? "confirmed" : "unconfirmed",
		...(result && /^[A-Z_]+$/u.test(result.code) && { code: result.code }),
		...(result?.step && probeSteps.includes(result.step) && { step: result.step }),
		...(Number.isSafeInteger(result?.nodeIndex) && { nodeIndex: result?.nodeIndex }),
		...(Array.isArray(result?.samples) && { sampleCount: result.samples.length }),
	};
}

function safeChildError(error: unknown, scope: string) {
	const stderr = (error as { stderr?: unknown })?.stderr;
	if (typeof stderr !== "string") return;
	for (const line of stderr.split("\n")) {
		try {
			const data = JSON.parse(line);
			if (data.scope === scope && /^[A-Z_]+$/u.test(data.code)) return data.code as string;
		} catch {
			// Child output may include private paths or resource data.
		}
	}
}

export function readCoreDrainSupply(bytes: Buffer): Supply {
	const supply = JSON.parse(bytes.toString("utf8"));
	requireDrain(supply?.schemaVersion === 1 && Object.keys(supply).length === 4 &&
		Number.isSafeInteger(supply.revision) && supply.revision > 0 && supply.revision < Number.MAX_SAFE_INTEGER &&
		typeof supply.releaseUid === "string" && supply.releaseUid && digestPattern.test(supply.releaseSha256), "SUPPLY_INVALID");
	return supply;
}

type DrainServices = {
	command: string; environment: NodeJS.ProcessEnv; executorTree: string; directory: string; kubeconfig: string;
	kube: Kubernetes; run: Command; readAuthority: () => Authority; readRelease: ReadRelease;
	successorState: (revision: number) => string;
	readAdoptionReceipt: () => Resource;
	adoption: (baseline: ReturnType<ReadRelease>, receipt: Resource) => Promise<Adoption>;
	report: (facts: Resource) => void;
};

function adoptionReceiptStamp(receipt: Resource, target: Target) {
	const meta = receipt?.metadata;
	requireDrain(receipt?.kind === "Secret" && receipt.type === "Opaque" &&
		meta?.name === candidateReceiptName && meta.namespace === target.namespace &&
		meta.labels?.[ownerLabel] === target.installationId &&
		typeof meta.uid === "string" && meta.uid && typeof meta.resourceVersion === "string" && meta.resourceVersion &&
		!meta.deletionTimestamp &&
		typeof receipt.data?.["receipt.json"] === "string" &&
		typeof receipt.data?.[recoveryAdoptionAttemptKey] === "string", "ADOPTION_RECEIPT_DRIFT");
	return { uid: meta.uid, resourceVersion: meta.resourceVersion,
		sha256: digestOf(Object.entries(receipt.data).sort(([left], [right]) => left.localeCompare(right))) };
}

function readManaged(manifest: string, kube: Kubernetes) {
	return verifyManagedReleaseObjects(objects(manifest), names => {
		const observed = JSON.parse(kube(["get", ...names, "-o", "json"]));
		return observed.items ?? [observed];
	});
}

function readDependencies(inventory: Resource[], manifest: string, kube: Kubernetes) {
	const managed = new Set(inventory.map(objectKey));
	return requiredInputs(manifest, namespace)
		.filter(item => {
			requireDrain(item.namespace === namespace, "DEPENDENCY_DRIFT");
			return !managed.has(`${item.kind}/${item.name}`);
		})
		.map(({ kind, name, keys }) => {
			const current = JSON.parse(kube(["get", kind, name, "-o", "json"]));
			requireDrain(current.kind === kind && current.metadata?.name === name && current.metadata?.namespace === namespace &&
				[...keys].every(key => Object.hasOwn(current.data ?? {}, key)), "DEPENDENCY_DRIFT");
			return current;
		});
}

const dependencyDigest = (dependencies: Resource[]) =>
	digestOf(dependencies.map(object => [objectKey(object), object.metadata.uid, object.data, object.binaryData]));

function assertAbsent(kube: Kubernetes, keys: string[]) {
	for (const item of keys) {
		requireDrain(!kube(["get", item, "--ignore-not-found", "-o", "json"]).trim(), "ADMISSION_OBJECT_EXISTS");
	}
}

function readPvc(kube: Kubernetes, requested: Adoption["pvc"]) {
	requireDrain(namePattern.test(requested?.name) && typeof requested.uid === "string" && requested.uid, "PVC_DRIFT");
	const observed = JSON.parse(kube(["get", "pvc", requested.name, "-o", "json"]));
	requireDrain(observed.kind === "PersistentVolumeClaim" && observed.metadata?.namespace === namespace &&
		observed.metadata?.name === requested.name && observed.metadata?.uid === requested.uid &&
		observed.status?.phase === "Bound", "PVC_DRIFT");
	stamp(observed);
	return observed;
}

export async function runCoreDrain({
	command, environment, executorTree, directory, kubeconfig, kube, run, readAuthority, readRelease, successorState,
	readAdoptionReceipt, adoption, report,
}: DrainServices) {
	const nowSource = sourceIdentity(environment.GITHUB_SHA ?? "", executorTree);
	const executor = { ...nowSource, operation: `${environment.GITHUB_RUN_ID}/${environment.GITHUB_RUN_ATTEMPT}` };
	requireDrain(operationPattern.test(executor.operation), "EXECUTOR_SOURCE");
	const authority = readAuthority();
	const { target, supply } = authority;
	requireDrain(target.namespace === namespace, "TARGET_MISMATCH");
	const { revision } = supply;
	const slot = readSlot(kube, target);
	const original = slot.data?.["operation.json"] && decode(slot.data["operation.json"]);
	const publicBinding = { kind: "ack-4405-core-drain", namespace, namespaceUid: target.namespaceUid, release, revision,
		baselineReleaseUid: supply.releaseUid, executor, fieldAcceptanceSigned: false };
	const emit = (facts: Resource) => report({ ...publicBinding, ...facts });
	const plan = original?.plan;
	if (original) {
		requireDrain(original.schemaVersion === 1 && original.slotUid === slot.metadata.uid &&
			isDeepStrictEqual(original.target, target) && isDeepStrictEqual(original.supply, supply) &&
			operationPattern.test(original.executor?.operation) && /^[a-f0-9]{12}$/u.test(original.probeRun), "OPERATION_BINDING_DRIFT");
		sourceIdentity(original.executor.source, original.executor.tree);
		requireDrain(original.probeRun === digestOf([original.executor, namespace]).slice(7, 19) &&
			["probing", "planned", "attempted"].includes(original.state), "OPERATION_BINDING_DRIFT");
		if (original.state !== "probing") {
			requireDrain(isDeepStrictEqual(plan?.executor, original.executor) && isDeepStrictEqual(plan?.target, target) &&
				isDeepStrictEqual(plan?.supply, supply) && plan?.slotUid === slot.metadata.uid &&
				original.planSha256 === digestOf(plan) && hash(original.evidence) === plan.evidenceSha256,
			"PLAN_BINDING_DRIFT");
		}
	}

	const observedState = () => successorState(revision);
	const plannedFacts = original && { planExecutor: original.executor, probeRun: original.probeRun,
		planSha256: original.planSha256, evidenceSha256: plan?.evidenceSha256, evidenceExpiresAt: plan?.expiresAt };
	const installed = () => {
		const next = readRelease(revision + 1);
		stamp(next.secret);
		requireDrain(next.status === "deployed" && next.record.version === revision + 1 &&
			next.record.name === release && next.record.namespace === namespace &&
			next.secret.metadata.uid !== supply.releaseUid &&
			digestOf(next.record.config) === plan.valuesSha256 && chartDigest(next.record.chart) === plan.chartSha256 &&
			renderedHash(next.record.manifest) === plan.manifestSha256, "HELM_UNCONFIRMED");
		const inventory = readManaged(next.record.manifest, kube);
		requireDrain(inventory.filter(item => !admissionObjects.includes(objectKey(item))).every(item =>
			plan.objectUids[objectKey(item)] === item.metadata.uid), "INSTALLED_OBJECT_REPLACED");
		requireDrain(dependencyDigest(readDependencies(inventory, next.record.manifest, kube)) === plan.dependenciesSha256 &&
			isDeepStrictEqual(observedSessionComputes(inventory, namespace), ["eci"]), "INSTALLED_ADMISSION_UNCONFIRMED");
		readPvc(kube, plan.pvc);
		for (const item of inventory.filter(item => ["Deployment/agent-infra-api", "Deployment/agent-infra-worker"].includes(objectKey(item)))) {
			const { generation } = item.metadata;
			const status = item.status;
			const replicas = item.spec.replicas ?? 1;
			requireDrain(generation > 0 && replicas > 0 && status?.observedGeneration === generation &&
				status.updatedReplicas === replicas && status.readyReplicas === replicas &&
				status.availableReplicas === replicas && status.replicas === replicas, "ROLLOUT_UNCONFIRMED");
		}
		return next.secret.metadata.uid;
	};
	function reportInstalled() {
		try {
			requireDrain(observedState() === "present", "HELM_UNCONFIRMED");
			const releaseUid = installed();
			emit({ ...plannedFacts, status: "drained", observedRevision: revision + 1, releaseUid,
				drainExecutor: original.attempt, retainedSdkImage: plan.sdkImage, networkPolicyAtAttempt: "passed" });
		} catch {
			emit({ ...plannedFacts, status: "unconfirmed", drainExecutor: original.attempt, successorState: observedState() });
		}
	}
	if (command === "core-drain-status") {
		const baseline = readRelease(revision);
		stamp(baseline.secret);
		requireDrain(baseline.secret.metadata.uid === supply.releaseUid && baseline.record.version === revision &&
			baseline.record.name === release && baseline.record.namespace === namespace &&
			((baseline.status === "deployed" && baseline.digest === supply.releaseSha256) ||
				(original?.state === "attempted" && baseline.status === "superseded" &&
					releaseContentDigest(baseline.record) === plan.baselineContentSha256)), "RELEASE_BASELINE_DRIFT");
		if (!original) {
			emit({ status: "not-planned", successorState: observedState() });
		} else if (original.state === "probing") {
			const remaining = probeInventory(kube, original.probeRun);
			emit({ ...plannedFacts, ...reportProbe(original.probeResult), remainingProbeObjects: remaining.length });
		} else if (original.state === "planned") {
			emit({ ...plannedFacts, status: Date.parse(plan.expiresAt) > Date.now() ? "planned" : "expired",
				successorState: observedState() });
		} else {
			sourceIdentity(original.attempt?.source, original.attempt?.tree);
			requireDrain(operationPattern.test(original.attempt?.operation), "OPERATION_BINDING_DRIFT");
			reportInstalled();
		}
		return;
	}
	const planning = command === "plan-core-drain";
	requireDrain(planning || command === "drain-core", "COMMAND_INVALID");
	if (planning) {
		const canRenew = original && original.executor.operation !== executor.operation &&
			(original.state === "probing" || (original.state === "planned" && Date.parse(plan.expiresAt) <= Date.now()));
		requireDrain(!original || (canRenew && probeInventory(kube, original.probeRun).length === 0), "OPERATION_NOT_AVAILABLE");
		requireDrain(original || !slot.data?.["approval.json"], "APPROVAL_MISMATCH");
	}
	if (!planning) {
		if (!original || original.state === "probing") {
			emit({ status: "preflight-rejected", networkPolicy: "unknown", code: "EVIDENCE_REQUIRED" });
			throw new CoreDrainError("ACK_4405_DRAIN_EVIDENCE_REQUIRED");
		}
		requireDrain(original?.state === "planned", "OPERATION_NOT_AVAILABLE");
		const approval = slot.data?.["approval.json"] && decode(slot.data["approval.json"]);
		requireDrain(isDeepStrictEqual(approval, { schemaVersion: 1, planSha256: original.planSha256 }), "APPROVAL_MISMATCH");
		if (!(Date.parse(plan.expiresAt) > Date.now())) {
			emit({ ...plannedFacts, status: "preflight-rejected", networkPolicy: "unknown", code: "EVIDENCE_EXPIRED" });
			throw new CoreDrainError("ACK_4405_DRAIN_EVIDENCE_EXPIRED");
		}
	}
	const initial = readRelease(revision);
	const assertBase = (stored: ReturnType<ReadRelease>) => {
		requireDrain(stored.record.version === revision && stored.record.name === release && stored.record.namespace === namespace &&
			stored.status === "deployed" && stored.secret.metadata.uid === supply.releaseUid && stored.digest === supply.releaseSha256 &&
			observedState() === "not-found", "RELEASE_BASELINE_DRIFT");
	};
	assertBase(initial);
	const readReceipt = () => {
		try {
			return readAdoptionReceipt();
		} catch {
			throw new CoreDrainError("ACK_4405_DRAIN_ADOPTION_RECEIPT_DRIFT");
		}
	};
	const receipt = readReceipt();
	const adoptionReceipt = adoptionReceiptStamp(receipt, target);
	const assertAdoptionReceipt = () => requireDrain(
		isDeepStrictEqual(adoptionReceiptStamp(readReceipt(), target), adoptionReceipt), "ADOPTION_RECEIPT_DRIFT");
	if (!planning) requireDrain(isDeepStrictEqual(plan.adoptionReceipt, adoptionReceipt), "ADOPTION_RECEIPT_DRIFT");
	const binding = await adoption(initial, receipt);
	const { sdkImage, probeImage, probePullSecret, appSource, pvc } = binding;
	requireDrain(initial.record.config?.sigCorePilot === "new" && initial.record.config.sigCoreSdkTrialImage === sdkImage &&
		typeof sdkImage === "string" && digestPattern.test(sdkImage.split("@").at(-1) ?? "") &&
		typeof probeImage === "string" && digestPattern.test(probeImage.split("@").at(-1) ?? "") &&
		(probePullSecret === undefined || namePattern.test(probePullSecret)) && sourcePattern.test(appSource), "RETAINED_IMAGE_MISMATCH");
	const desired = { ...initial.record.config, sigCorePilot: "drain" };
	const values = JSON.stringify(desired);
	const chart = join(directory, "installed-chart");
	restoreInstalledChart(initial.record.chart, chart);
	const helmArgs = ["upgrade", release, chart, "--namespace", namespace, "--kubeconfig", kubeconfig,
		"--reset-values", "--no-hooks", "--history-max", "0", "-f", "-", "-o", "json"];
	const prepared = JSON.parse(run("helm", [...helmArgs, "--dry-run=server"], { input: values }));
	const chartSha256 = chartDigest(initial.record.chart);
	requireDrain(prepared.name === release && prepared.namespace === namespace && prepared.version === revision + 1 &&
		isDeepStrictEqual(prepared.config, desired) && chartDigest(prepared.chart) === chartSha256, "HELM_PLAN_DRIFT");
	const newAdmission = validateCoreDrainManifest(initial.record.manifest, prepared.manifest, sdkImage);
	const current = () => {
		const reread = readAuthority();
		requireDrain(isDeepStrictEqual(reread, authority), "AUTHORITY_DRIFT");
		const stored = readRelease(revision);
		assertBase(stored);
		assertAbsent(kube, newAdmission);
		const managed = readManaged(stored.record.manifest, kube);
		const dependencies = readDependencies(managed, stored.record.manifest, kube);
		const stamps = [stored.secret, ...managed, ...dependencies, readPvc(kube, pvc)].map(stamp);
		return {
			stamp: digestOf(stamps),
			// The temporary Pods change the managed quota status and its resourceVersion.
			probeStamp: digestOf(stamps.map(entry => entry[0] === "ResourceQuota/agent-infra-ack-quota" ? entry.slice(0, 2) : entry)),
			objectUids: Object.fromEntries(managed.map(resource => [objectKey(resource), resource.metadata.uid])),
			dependencies: dependencyDigest(dependencies),
		};
	};
	const baseline = current();
	const material = {
		target, supply, adoptionReceipt, appSource, sdkImage, probeImage, probePullSecret, pvc, slotUid: slot.metadata.uid, objectUids: baseline.objectUids,
		dependenciesSha256: baseline.dependencies, chartSha256, baselineContentSha256: releaseContentDigest(initial.record),
		manifestSha256: renderedHash(prepared.manifest), valuesSha256: hash(values),
	};
	const manifestFile = join(directory, "drain-manifest.yaml");
	const valuesFile = join(directory, "drain-values.json");
	const evidenceFile = join(directory, "networkpolicy-evidence.json");
	writeFileSync(manifestFile, prepared.manifest, { flag: "wx", mode: 0o600 });
	writeFileSync(valuesFile, values, { flag: "wx", mode: 0o600 });
	const env = { ...environment, KUBECONFIG: kubeconfig, KUBECTL_BIN: "kubectl", ACK_KUBECONFIG: kubeconfig,
		ACK_NAMESPACE: namespace, ACK_CLUSTER_ID: target.clusterUid, ACK_RELEASE: release, ACK_CHART_DIR: chart,
		ACK_BOOTSTRAP_INPUTS_FILE: "", ACK_ATOMIC_PEER_MANIFEST_FILE: "", ACK_RENDERED_MANIFEST_FILE: manifestFile,
		ACK_VALUES_FILE: valuesFile, ACK_NETWORKPOLICY_EVIDENCE_FILE: evidenceFile };
	const preflight = () => {
		try {
			run("bash", ["-c", 'source "$1"; ack_release_preflight "$2" "" --values "$ACK_VALUES_FILE"', "--",
				fileURLToPath(new URL("./preflight.sh", import.meta.url)), manifestFile], { env, timeout: 180_000 });
		} catch (error) {
			emit({ status: "preflight-rejected", networkPolicy: "unknown", code: safeChildError(error, "networkpolicy-enforcement") ?? "PREFLIGHT_REJECTED" });
			throw new CoreDrainError("ACK_4405_DRAIN_PREFLIGHT_REJECTED");
		}
	};
	if (planning) {
		let probing: Resource;
		let probeSlot: Resource;
		const evidence = probeEvidence({ kube, run, directory, env, executor, image: probeImage, pullSecret: probePullSecret, report: emit, start: probeRun => {
			requireDrain(isDeepStrictEqual(stamp(readSlot(kube, target)), stamp(slot)) &&
				isDeepStrictEqual(current(), baseline), "BASELINE_DRIFT");
			assertAdoptionReceipt();
			probing = { schemaVersion: 1, state: "probing", target, supply, executor, probeRun, slotUid: slot.metadata.uid };
			probeSlot = updateSlot(kube, directory, target, slot, probing);
		}, finish: probeResult => {
			probing = { ...probing, probeResult };
			probeSlot = updateSlot(kube, directory, target, probeSlot!, probing);
			if (probeResult.networkPolicy !== "passed" || probeResult.cleanup !== "confirmed")
				emit({ probeRun: probing.probeRun, ...reportProbe(probeResult) });
		} });
		writeFileSync(evidenceFile, evidence.bytes, { flag: "wx", mode: 0o600 });
		preflight();
		const afterProbe = current();
		requireDrain(afterProbe.probeStamp === baseline.probeStamp && afterProbe.dependencies === baseline.dependencies, "BASELINE_DRIFT");
		assertAdoptionReceipt();
		const approvedMaterial = { ...material, executor, expiresAt: evidence.expiresAt,
			evidenceSha256: hash(evidence.bytes) };
		const planSha256 = digestOf(approvedMaterial);
		updateSlot(kube, directory, target, probeSlot!, { ...probing!, state: "planned",
			plan: approvedMaterial, planSha256, evidence: evidence.bytes });
		emit({ status: "planned", planSha256, probeRun: probing!.probeRun,
			evidenceSha256: approvedMaterial.evidenceSha256, expiresAt: evidence.expiresAt, networkPolicy: "passed" });
		return;
	}

	requireDrain(Object.entries(material).every(([key, value]) => isDeepStrictEqual(plan[key], value)), "PLAN_DRIFT");
	writeFileSync(evidenceFile, original.evidence, { flag: "wx", mode: 0o600 });
	preflight();
	requireDrain(Date.parse(plan.expiresAt) > Date.now() && isDeepStrictEqual(current(), baseline) &&
		isDeepStrictEqual(stamp(readSlot(kube, target)), stamp(slot)), "PREWRITE_DRIFT");
	assertAdoptionReceipt();
	const confirmed = updateSlot(kube, directory, target, slot, { ...original, state: "attempted", attempt: executor });
	preflight();
	const beforeHelm = current();
	requireDrain(isDeepStrictEqual(beforeHelm, baseline) &&
		isDeepStrictEqual(stamp(readSlot(kube, target)), stamp(confirmed)), "POST_CLAIM_DRIFT");
	assertAdoptionReceipt();
	requireDrain(Date.parse(plan.expiresAt) > Date.now(), "POST_CLAIM_DRIFT");
	try {
		run("helm", [...helmArgs, "--wait", "--timeout", "10m", "--post-renderer", process.execPath,
			"--post-renderer-args", fileURLToPath(new URL("./isolated-publication-assembly.ts", import.meta.url)),
			"--post-renderer-args", "assert-rendered", "--post-renderer-args", plan.manifestSha256],
		{ input: values, timeout: 630_000 });
		const releaseUid = installed();
		emit({ ...plannedFacts, status: "drained", observedRevision: revision + 1, releaseUid,
			drainExecutor: executor, retainedSdkImage: sdkImage, networkPolicy: "passed" });
	} catch {
		emit({ ...plannedFacts, status: "unconfirmed", drainExecutor: executor, successorState: observedState() });
		throw new CoreDrainError("ACK_4405_DRAIN_APPLY_UNCONFIRMED");
	}
}
