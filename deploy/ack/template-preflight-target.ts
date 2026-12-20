import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { prepareProductionMeasurement } from "./template-preflight-measurement.ts";

type JobInputs = Parameters<typeof prepareProductionMeasurement>[0];
type Policy = JobInputs["policy"];
type JobApp = Parameters<typeof prepareProductionMeasurement>[1];
type Context = JobInputs["context"];
type NetworkPolicy = Pick<Policy, "modelEgress" | "dnsEgress" | "allowedPodTopologyLabelValues">;
type Read<T> = T | Promise<T>;

type TargetChecks = {
	context: Context;
	capacity: unknown;
	templatesManifest: { commitSha: unknown };
	kubeconfig: string;
	/** Read one namespace through the existing client bound to this kubeconfig. */
	readNamespace(name: string): Read<unknown>;
	/** Recheck the previously selected App source using the existing source verifier. */
	verifySource(sourceCommit: string): Read<void>;
};

type MeasurementChecks<Settings extends JobInputs["settings"]> = TargetChecks & {
	readCheckedSettings(): Read<Settings>;
	relayKeyFile: string;
	policy: Policy;
	app?: Pick<JobApp, "projectTemplatePreflightWorkerPolicy">;
	compute?: JobInputs["compute"];
	sdkCapacity?: boolean;
};

const namespaceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const commit = /^[a-f0-9]{40}$/u;
const bootstrapLabel = "agent-infra.agora.io/bootstrap-id";
const capacityKeys = new Set(["schemaVersion", "resourceProfileRef", "resources", "codexSessionExecutor", "workspaceSnapshotEgress",
	"storageSize", "storageClassName", "modelEgress", "dnsEgress", "allowedPodTopologyLabelValues"]);
const kubeconfigInvalid = "PREFLIGHT_KUBECONFIG_INVALID";
const relayInvalid = "PREFLIGHT_RELAY_FILE_INVALID";

function privateFile(path: string, code: string) {
	try {
		assert(isAbsolute(path) && !/[\r\n\0]/u.test(path) && path === realpathSync(path));
		const stat = lstatSync(path, { bigint: true });
		assert(stat.isFile() && stat.uid === BigInt(process.getuid?.() ?? -1) && (stat.mode & 0o077n) === 0n);
		return stat;
	} catch { throw new Error(code); }
}

function confirmPrivateFile(path: string, code: string, initial: ReturnType<typeof privateFile>) {
	const observed = privateFile(path, code);
	assert(observed.dev === initial.dev && observed.ino === initial.ino && observed.ctimeNs === initial.ctimeNs, code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

async function readNamespaceMetadata(read: TargetChecks["readNamespace"], name: string) {
	try {
		const response = await read(name);
		assert(isRecord(response) && (response.kind === undefined || response.kind === "Namespace") && isRecord(response.metadata));
		const { metadata } = response;
		assert((metadata.name === undefined || metadata.name === name) && !metadata.deletionTimestamp &&
			typeof metadata.uid === "string" && metadata.uid.length > 0);
		return metadata;
	} catch { throw new Error("PREFLIGHT_NAMESPACE_READ_FAILED"); }
}

async function checkTarget(input: TargetChecks) {
	const { kubeconfig, capacity, templatesManifest, readNamespace, verifySource } = input;
	const entry = privateFile(kubeconfig, kubeconfigInvalid);
	assert(isRecord(capacity) && Object.hasOwn(capacity, "schemaVersion") && capacity.schemaVersion === 1 && Object.keys(capacity).every(key => capacityKeys.has(key)),
		"PREFLIGHT_CAPACITY_DECLARATION_INVALID");
	let networkPolicy: NetworkPolicy;
	try {
		networkPolicy = structuredClone({
			modelEgress: Object.hasOwn(capacity, "modelEgress") ? capacity.modelEgress : undefined,
			dnsEgress: Object.hasOwn(capacity, "dnsEgress") ? capacity.dnsEgress : undefined,
			allowedPodTopologyLabelValues: Object.hasOwn(capacity, "allowedPodTopologyLabelValues") ? capacity.allowedPodTopologyLabelValues : undefined,
		});
	} catch { throw new Error("PREFLIGHT_CAPACITY_DECLARATION_INVALID"); }

	assert(isRecord(input.context), "PREFLIGHT_INSTALLATION_INVALID");
	const { sourceCommit, clusterUid, namespace, namespaceUid, installationId } = input.context;
	assert(typeof sourceCommit === "string" && commit.test(sourceCommit) && templatesManifest?.commitSha === sourceCommit, "PREFLIGHT_RELEASE_SOURCE_MISMATCH");
	assert(typeof namespace === "string" && namespaceName.test(namespace) && namespace !== "kube-system" &&
		[clusterUid, namespaceUid, installationId].every(value => typeof value === "string" && value.trim().length > 0),
		"PREFLIGHT_INSTALLATION_INVALID");

	const system = await readNamespaceMetadata(readNamespace, "kube-system");
	assert(system.uid === clusterUid, "PREFLIGHT_CLUSTER_MISMATCH");
	confirmPrivateFile(kubeconfig, kubeconfigInvalid, entry);
	const target = await readNamespaceMetadata(readNamespace, namespace);
	assert(target.uid === namespaceUid && isRecord(target.labels) && target.labels[bootstrapLabel] === installationId,
		"PREFLIGHT_NAMESPACE_MISMATCH");
	confirmPrivateFile(kubeconfig, kubeconfigInvalid, entry);
	try { await verifySource(sourceCommit); }
	catch { throw new Error("PREFLIGHT_SOURCE_INVALID"); }
	confirmPrivateFile(kubeconfig, kubeconfigInvalid, entry);

	return { context: { sourceCommit, clusterUid, namespace, namespaceUid, installationId }, networkPolicy };
}

/** Common read-only checks for running verification. No settings or relay read is needed. */
export async function checkTemplatePreflightTarget(input: TargetChecks): Promise<Context> {
	return (await checkTarget(input)).context;
}

/** Check the ordinary or retained measurement target and project policy from the selected deployment inputs. */
export async function prepareTemplatePreflightTarget<Settings extends JobInputs["settings"]>(input: MeasurementChecks<Settings>) {
	let settings: Settings;
	try { settings = await input.readCheckedSettings(); }
	catch { throw new Error("PREFLIGHT_TEMPLATE_SETTINGS_INVALID"); }
	const { app, compute, policy, relayKeyFile, sdkCapacity } = input;
	const entry = privateFile(relayKeyFile, relayInvalid);
	const { context, networkPolicy } = await checkTarget(input);
	if (typeof app?.projectTemplatePreflightWorkerPolicy !== "function") {
		assert(!compute && !sdkCapacity, "ACS_PREFLIGHT_UNSUPPORTED");
		confirmPrivateFile(relayKeyFile, relayInvalid, entry);
		return { context, settings, relayKeyFile, networkPolicy, trustedPolicy: undefined };
	}
	let trustedPolicy: Policy;
	try {
		trustedPolicy = app.projectTemplatePreflightWorkerPolicy(structuredClone({ ...policy, ...networkPolicy }));
		assert(Object.entries(networkPolicy).every(([key, value]) => isDeepStrictEqual(trustedPolicy[key as keyof NetworkPolicy], value)));
	} catch { throw new Error("PREFLIGHT_WORKER_POLICY_INVALID"); }
	confirmPrivateFile(relayKeyFile, relayInvalid, entry);
	return { context, settings, relayKeyFile, networkPolicy, trustedPolicy };
}
