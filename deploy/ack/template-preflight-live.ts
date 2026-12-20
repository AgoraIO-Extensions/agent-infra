import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseAllDocuments } from "yaml";
import type { WorkloadExecutionCapacityV1, WorkloadResourceConfigurationV1,
	workloadResourceConfigurationHashV1 } from "../../packages/platform-core/src/workload-resource-configuration.ts";
import type { codexAcsPlacementV1 } from "./networkpolicy-enforcement.mjs";

type Profiles = readonly WorkloadExecutionCapacityV1[];
type Binding = { templateId: string; imageDigest: string };
type Target = { binding: Binding; policy: { resourceProfileRef: string }; resourceConfigurationHash: string };
type Declaration = WorkloadResourceConfigurationV1 & { schemaVersion: 1 } & Record<string, unknown>;
type WorkerReadback = {
	kubectl: (...args: string[]) => string;
	codexAcsPlacementV1: typeof codexAcsPlacementV1;
	workloadResourceConfigurationHashV1: typeof workloadResourceConfigurationHashV1;
	compute?: ReturnType<typeof codexAcsPlacementV1>;
	ingressClassName?: string;
};
type Input = {
	namespace: string;
	capacity: Declaration;
	sessionRuntimePlacement?: WorkloadResourceConfigurationV1["sessionRuntimePlacement"];
	plan: { current: readonly Target[]; retained: readonly Target[]; resourceConfigurationHash: string };
	verifyMount: () => void | Promise<void>;
	readProfiles: () => Profiles;
	ordinaryReadback: { required: boolean; output?: string; manifest?: string };
	workerReadback?: WorkerReadback;
	report?: (line: string) => void;
};
type Pod = {
	metadata: { name?: string; namespace?: string; deletionTimestamp?: string };
	spec: unknown;
	status?: { conditions?: { type?: string; status?: string }[] };
};

const ordinaryUnavailable = "DEPLOY_ORDINARY_READBACK_UNAVAILABLE";
const computeDrift = "CAPACITY_WORKER_COMPUTE_DRIFT";
const workerUnavailable = "PREFLIGHT_LIVE_WORKER_UNAVAILABLE";
const workerSelector = "app.kubernetes.io/name=agent-infra,app.kubernetes.io/component=platform-worker";
const podName = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
// Keep the in-container read limited to the live capacity tuple and loaded profiles.
const readWorkerCapacity = `
const { workloadInput } = await import("file:///app/dist/configuration.mjs");
const policy = workloadInput.policy;
const placement = process.env.AGENT_INFRA_SESSION_RUNTIME_PLACEMENT;
console.log(JSON.stringify({
	namespace: policy.namespace, ingressClassName: policy.ingressClassName,
	resourceProfileRef: policy.resourceProfileRef, resources: policy.resources,
	sessionRuntimePlacement: placement === undefined ? undefined : JSON.parse(placement),
	codexSessionExecutor: policy.codexSessionExecutor, workspaceSnapshotEgress: policy.workspaceSnapshotEgress,
	storageSize: policy.storageSize, storageClassName: policy.storageClassName,
	modelEgress: policy.modelEgress, dnsEgress: policy.dnsEgress,
	allowedPodTopologyLabelValues: policy.allowedPodTopologyLabelValues, profiles: workloadInput.executionCapacityProfiles,
}));
process.exit(0);
`;

function writeOrdinaryReadbackInput(input: Input, output: string, tuple: Record<string, unknown>, profiles: Profiles) {
	try {
		const { namespace, ordinaryReadback: { manifest }, sessionRuntimePlacement } = input;
		if (!isAbsolute(output) || /[\r\n\0]/u.test(output) || typeof manifest !== "string") throw new Error();
		const ingresses = parseAllDocuments(manifest, { logLevel: "silent" }).map(document => {
			if (document.errors.length) throw new Error();
			return document.toJSON();
		}).filter(item => item?.kind === "Ingress" && item.metadata?.name === "agent-infra-web" &&
			(item.metadata.namespace ?? namespace) === namespace);
		const ingressClassName = ingresses[0]?.spec?.ingressClassName;
		if (ingresses.length !== 1 || typeof ingressClassName !== "string" || !ingressClassName.trim()) throw new Error();
		const payload = { policy: { ...tuple, namespace, ingressClassName, sessionRuntimePlacement }, profiles };
		writeFileSync(output, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag: "wx" });
	} catch {
		throw new Error(ordinaryUnavailable);
	}
}

function workerJson(kubectl: WorkerReadback["kubectl"], ...args: string[]) {
	try {
		const value = JSON.parse(kubectl(...args));
		if (value && typeof value === "object" && !Array.isArray(value)) return value;
	} catch { /* Keep command stderr and invalid response contents out of the result. */ }
	throw new Error(workerUnavailable);
}

function verifyWorkerPods(input: Input, tuple: Record<string, unknown>, profiles: Profiles) {
	const { namespace, plan: { resourceConfigurationHash }, workerReadback: worker } = input;
	if (!worker || typeof worker.kubectl !== "function" || typeof worker.codexAcsPlacementV1 !== "function" ||
		typeof worker.workloadResourceConfigurationHashV1 !== "function") throw new Error(workerUnavailable);
	const listed = workerJson(worker.kubectl, "-n", namespace, "get", "pods", "-l", workerSelector, "-o", "json");
	if (!Array.isArray(listed.items) || listed.items.some(pod => !pod?.metadata || typeof pod.metadata !== "object" ||
		(pod.status?.conditions != null && !Array.isArray(pod.status.conditions)))) throw new Error(workerUnavailable);
	const pods = (listed.items as Pod[]).filter(pod => !pod.metadata.deletionTimestamp &&
		pod.status?.conditions?.some(condition => condition?.type === "Ready" && condition.status === "True"));
	if (!pods.length) throw new Error(workerUnavailable);
	return pods.map(({ metadata, spec }) => {
		const name = metadata?.name;
		if (typeof name !== "string" || !podName.test(name) || (metadata.namespace !== undefined && metadata.namespace !== namespace))
			throw new Error(workerUnavailable);
		try {
			if (!isDeepStrictEqual(worker.codexAcsPlacementV1({ metadata, spec: { template: { spec } } }, namespace), worker.compute))
				throw new Error(computeDrift);
		} catch {
			throw new Error(computeDrift);
		}
		const live = workerJson(worker.kubectl, "-n", namespace, "exec", name, "-c", "platform-worker", "--", "node", "--input-type=module", "-e", readWorkerCapacity);
		if (!isDeepStrictEqual(live.sessionRuntimePlacement, input.sessionRuntimePlacement)) throw new Error(computeDrift);
		if (live.namespace !== namespace || (worker.ingressClassName !== undefined && live.ingressClassName !== worker.ingressClassName) ||
			Object.keys(tuple).some(key => !isDeepStrictEqual(live[key], tuple[key]))) throw new Error("PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT");
		let hash: string;
		try { hash = worker.workloadResourceConfigurationHashV1(live); }
		catch { throw new Error("PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT"); }
		if (hash !== resourceConfigurationHash || !isDeepStrictEqual(live.profiles, profiles))
			throw new Error("PREFLIGHT_LIVE_WORKER_CAPACITY_DRIFT");
		input.report?.(`${name}: capacity tuple, resource hash ${hash} and ${profiles.length} profiles match the deployment inputs`);
		return name;
	});
}

/** Run after the capacity plan and SDK ledger are selected, using their existing protected mount check. */
export async function verifyTemplatePreflightLive(input: Input) {
	try { await input.verifyMount(); }
	catch (error) {
		const code = error instanceof Error ? error.message : "";
		throw new Error(/^RETAINED_SDK_CAPACITY_(?:INPUT_DRIFT|MISSING|MOUNT_DRIFT|AMBIGUOUS)$/u.test(code)
			? code : "PREFLIGHT_CAPACITY_MOUNT_INPUT_INVALID");
	}
	let profiles: Profiles;
	try { profiles = input.readProfiles(); }
	catch { throw new Error("PREFLIGHT_LIVE_PROFILES_UNAVAILABLE"); }
	if (!Array.isArray(profiles)) throw new Error("PREFLIGHT_LIVE_PROFILES_UNAVAILABLE");
	const matches = ({ binding, policy, resourceConfigurationHash }: Target) => profiles.some(profile =>
		profile?.imageDigest === binding.imageDigest && profile.resourceProfileRef === policy.resourceProfileRef &&
		profile.resourceConfigurationHash === resourceConfigurationHash);
	const { capacity: { schemaVersion: _version, ...tuple }, plan, ordinaryReadback } = input;
	if (!plan.current.length || !plan.current.every(matches)) throw new Error("PREFLIGHT_LIVE_CURRENT_CAPACITY_MISSING");
	if (typeof ordinaryReadback?.required !== "boolean") throw new Error(ordinaryUnavailable);
	let verifiedWorkers: string[] = [];
	if (ordinaryReadback.output !== undefined) writeOrdinaryReadbackInput(input, ordinaryReadback.output, tuple, profiles);
	else {
		if (ordinaryReadback.required) throw new Error(ordinaryUnavailable);
		verifiedWorkers = verifyWorkerPods(input, tuple, profiles);
	}
	const missingRetained = plan.retained.filter(target => !matches(target)).map(({ binding }) => binding);
	input.report?.(`retained bindings without their selected capacity profile: ${missingRetained.length} of ${plan.retained.length}` +
		(missingRetained.length ? ` (${missingRetained.map(binding => `${binding.templateId} ${binding.imageDigest.slice(7, 19)}`).join(", ")})` : ""));
	return { verifiedWorkers, missingRetained };
}
