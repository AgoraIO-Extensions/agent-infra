import { planHash } from "./consumption-hash.ts";
import type { ConsumptionContext, ConsumptionPod, ConsumptionRow } from "./consumption-plan.ts";
import { classifyPlacement, type SchedulingNode, type SchedulingSpec } from "./consumption-scheduling.ts";

type Declaration = { kind: string; name: string; pod: ConsumptionPod & SchedulingSpec };
type LiveRow = Declaration & {
	uid: string;
	rv: string;
	owners?: readonly string[];
	metadata?: { labels?: Record<string, string> };
	replicas?: number;
	terminal?: boolean;
	phase?: string;
};
type LiveProjection = {
	live: readonly LiveRow[];
	declarations: readonly Declaration[];
	coverage: { controllerUids: readonly string[]; podUids: readonly string[] };
	normalConsumers: readonly ConsumptionRow[];
	context: Pick<ConsumptionContext, "namespace" | "sourceSha" | "configHash">;
	nodes: readonly SchedulingNode[];
	preparation: readonly (readonly string[])[];
};

const podImages = (pod: ConsumptionPod) => ({
	containers: pod.containers.map(({ name, image }) => ({ name, image })),
	initContainers: (pod.initContainers ?? []).map(({ name, image }) => ({ name, image })),
});
const identityKey = (row: Declaration) => `${row.kind}:${row.name}`;
const terminalJob = (row: LiveRow) => row.kind === "Job" && row.terminal === true;

function rootOwner(row: LiveRow, byUid: ReadonlyMap<string, LiveRow>) {
	const seen = new Set<string>();
	let current = row;
	while (current.owners?.length) {
		const [owner] = current.owners;
		if (current.owners.length !== 1 || !owner || seen.has(current.uid) || seen.size >= 64)
			throw new Error("CACHE_OWNER_CHAIN_UNKNOWN");
		seen.add(current.uid);
		const parent = byUid.get(owner);
		if (!parent) throw new Error("CACHE_OWNER_CHAIN_UNKNOWN");
		current = parent;
	}
	return current;
}

function checkLiveImages(actual: ReturnType<typeof podImages>, expected: ReturnType<typeof podImages>, approved: ReadonlySet<string>) {
	for (const field of ["containers", "initContainers"] as const) {
		if (actual[field].length !== expected[field].length) throw new Error("CACHE_LIVE_TEMPLATE_CHANGED");
		for (const [index, container] of actual[field].entries()) {
			const declared = expected[field][index];
			if (!declared || container.name !== declared.name || container.image.split("@")[0] !== declared.image.split("@")[0] ||
				(container.image !== declared.image && !approved.has(container.image))) throw new Error("CACHE_LIVE_IMAGE_UNAPPROVED");
		}
	}
}

/** Binds live resources to rendered declarations or the normal Store inventory, including rolling Pods. */
export function projectLiveConsumers({ live, declarations, coverage, normalConsumers, context, nodes, preparation }: LiveProjection) {
	if (!coverage || !Array.isArray(coverage.controllerUids) || !Array.isArray(coverage.podUids))
		throw new Error("CACHE_LIVE_COVERAGE_MISSING");
	const byUid = new Map(live.map(row => [row.uid, row]));
	if (byUid.size !== live.length || live.some(row => !row.uid || !row.rv)) throw new Error("CACHE_LIVE_IDENTITY_INVALID");
	const declared = new Map(declarations.map(row => [identityKey(row), row]));
	const approved = new Set(preparation.flat());
	const runtime = new Set(coverage.controllerUids);
	const pods = new Set(coverage.podUids);
	const output: ConsumptionRow[] = [];

	for (const row of live) {
		if ((row.kind === "ReplicaSet" && row.replicas === 0) || terminalJob(row)) continue;
		if (row.kind === "Pod" && ["Succeeded", "Failed"].includes(row.phase ?? "")) {
			const [owner] = row.owners ?? [];
			const parent = row.owners?.length === 1 && owner ? byUid.get(owner) : undefined;
			if ((parent && terminalJob(parent)) || terminalJob(rootOwner(row, byUid))) continue;
		}
		if (row.kind === "Pod" && pods.has(row.uid)) continue;
		const parent = rootOwner(row, byUid);
		if (terminalJob(parent)) continue;
		if (runtime.has(parent.uid)) {
			if (row.kind === "Pod") {
				const actualHash = planHash(podImages(row.pod));
				const native = normalConsumers.find(consumer => consumer.key.startsWith("parent:") &&
					consumer.key.endsWith(":" + parent.name) && planHash(consumer.pod) === actualHash);
				if (!native) throw new Error("CACHE_RUNTIME_POD_IDENTITY_UNKNOWN");
				output.push({
					...native, key: `live-runtime:${row.uid}`, placement: classifyPlacement(row.pod, row.metadata, nodes),
					casHash: planHash({ uid: row.uid, rv: row.rv, sourceCas: native.casHash }),
				});
			}
			continue;
		}
		const declaration = declared.get(identityKey(parent));
		if (!declaration) throw new Error("CACHE_UNREGISTERED_CONSUMER");
		const actual = podImages(row.pod);
		checkLiveImages(actual, podImages(declaration.pod), approved);
		output.push({
			key: `live:${row.kind}:${row.uid}`, scope: "worker", namespace: context.namespace,
			sourceSha: context.sourceSha, configHash: context.configHash,
			placement: classifyPlacement(row.pod, row.metadata, nodes), pod: actual, templateHash: planHash(actual),
			casHash: planHash({ uid: row.uid, rv: row.rv, root: parent.uid }),
			authorityHash: planHash({ declaration, root: parent.uid }),
			imageAuthorities: Object.fromEntries([...actual.containers, ...actual.initContainers].map(container => [
				container.image, {
					kind: "retained", sourceSha: context.sourceSha, configHash: context.configHash,
					evidenceHash: planHash({ declaration: identityKey(parent), image: container.image, root: parent.uid }),
				},
			])),
		});
	}
	return output;
}
