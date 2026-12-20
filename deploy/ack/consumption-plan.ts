import { planHash } from "./consumption-hash.ts";
import { classifyPlacement, type Placement, type SchedulingNode } from "./consumption-scheduling.ts";

export { planHash } from "./consumption-hash.ts";

export type ConsumptionContext = {
	nodeInventoryHash: string;
	publication: { repository: string; runId: number; attempt: number };
	sourceSha: string;
	helmCommit: string;
	producerHash: string;
	renderHash: string;
	valuesHash: string;
	configHash: string;
	clusterUid: string;
	namespaceUid: string;
	namespace: string;
	release: string;
	hosts: readonly string[];
};
export type ConsumptionContainer = { name: string; image: string };
export type ConsumptionPod = {
	containers: readonly ConsumptionContainer[];
	initContainers?: readonly ConsumptionContainer[];
};
export type ImageAuthority = { kind: string; sourceSha: string; configHash: string; evidenceHash: string };
export type ConsumptionRow = {
	key: string;
	scope: string;
	casHash: string;
	templateHash: string;
	authorityHash: string;
	namespace: string;
	placement: Placement;
	sourceSha: string;
	configHash: string;
	pod: ConsumptionPod;
	imageAuthorities?: Record<string, ImageAuthority>;
};
type Scope = { kind: string; status: string; evidenceHash: string; enabled?: boolean };
type Inventory = {
	kind: string;
	status: string;
	enumerationComplete: boolean;
	truncated: boolean;
	context: ConsumptionContext;
	consumers: readonly ConsumptionRow[];
	scope: readonly Scope[];
};
type Manifest = {
	schemaVersion: number;
	commitSha: string;
	platform: string;
	images: Record<string, { repository: string; digest: string }>;
};
type Manifests = { platform: Manifest; templates: Manifest; runtime: Manifest };
type InventoryNode = SchedulingNode & { metadata: { uid: string } };
type PlanInput = {
	context: ConsumptionContext;
	manifests: Manifests;
	read: () => Promise<Inventory | null | undefined> | Inventory | null | undefined;
	nodeInventory?: readonly InventoryNode[];
	preparation?: readonly (readonly string[])[];
	maxGroups?: number;
	maxImages?: number;
};

const imagePattern = /^[a-z0-9.-]+(?::[0-9]+)?\/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$/u;
const sha = /^[a-f0-9]{64}$/u;
const commit = /^[a-f0-9]{40}$/u;
const scopes = ["worker", "session", "custom", "snapshot", "reserve", "retained"];
const requiredRoles = {
	platform: ["platformApi", "platformWorker", "web", "enterpriseDirectorySync"],
	templates: ["codex", "claude", "opencode", "pi"],
	runtime: ["runtimeHost"],
};

function check(value: unknown, code: string): asserts value {
	if (!value) throw new Error(code);
}

function identity(value: ConsumptionContext): ConsumptionContext {
	const { publication } = value ?? {};
	check(publication?.repository === "AgoraIO-Extensions/agent-infra" &&
		Number.isSafeInteger(publication.runId) && publication.runId > 0 &&
		Number.isSafeInteger(publication.attempt) && publication.attempt > 0 &&
		commit.test(value.sourceSha) && commit.test(value.helmCommit) && sha.test(value.producerHash) &&
		sha.test(value.renderHash) && sha.test(value.valuesHash) && sha.test(value.nodeInventoryHash) && sha.test(value.configHash) &&
		[value.clusterUid, value.namespaceUid, value.namespace, value.release]
			.every(field => typeof field === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/u.test(field)) &&
		Array.isArray(value.hosts) && value.hosts.length > 0 && value.hosts.every(host =>
			typeof host === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(host) && !host.includes("..")),
	"CACHE_CONTEXT_INVALID");
	check(value.configHash === planHash({
		helmHead: value.helmCommit, generatedHash: value.valuesHash, renderHash: value.renderHash, producerHash: value.producerHash,
	}), "CACHE_CONFIGURATION_HASH_INVALID");
	return {
		nodeInventoryHash: value.nodeInventoryHash,
		publication: { repository: publication.repository, runId: publication.runId, attempt: publication.attempt },
		sourceSha: value.sourceSha, helmCommit: value.helmCommit, producerHash: value.producerHash,
		renderHash: value.renderHash, valuesHash: value.valuesHash, configHash: value.configHash,
		clusterUid: value.clusterUid, namespaceUid: value.namespaceUid, namespace: value.namespace,
		release: value.release, hosts: [...new Set(value.hosts)].sort(),
	};
}

function publishedImages(manifests: Manifests, sourceSha: string) {
	const published = new Map<string, { role: string; sourceSha: string; manifestHash: string }>();
	for (const name of ["platform", "templates", "runtime"] as const) {
		const manifest = manifests[name];
		check(manifest?.schemaVersion === 1 && manifest.commitSha === sourceSha && manifest.platform === "linux/amd64",
			"CACHE_RELEASE_SOURCE_MISMATCH");
		check(manifest.images && requiredRoles[name].every(role => Object.hasOwn(manifest.images, role)), "CACHE_RELEASE_INCOMPLETE");
		const manifestHash = planHash(manifest);
		for (const [role, value] of Object.entries(manifest.images)) {
			const image = `${value.repository}@${value.digest}`;
			check(imagePattern.test(image), "CACHE_IMAGE_INVALID");
			published.set(image, { role, sourceSha: manifest.commitSha, manifestHash });
		}
	}
	return published;
}

function checkScopes(inventory: Inventory) {
	check(inventory.scope.length === scopes.length, "CACHE_SCOPE_INCOMPLETE");
	for (const kind of scopes) {
		const rows = inventory.scope.filter(row => row.kind === kind);
		const [evidence] = rows;
		check(rows.length === 1 && evidence && ["enumerated", "disabled"].includes(evidence.status) &&
			sha.test(evidence.evidenceHash), "CACHE_SCOPE_INCOMPLETE");
		if (evidence.status === "disabled") {
			check(!inventory.consumers.some(consumer => consumer.scope === kind), "CACHE_SCOPE_CONFLICT");
		}
	}
}

function projectConsumer(row: ConsumptionRow, expected: ConsumptionContext, published: ReturnType<typeof publishedImages>,
	seen: Set<string>, maxImages: number) {
	check(row && typeof row.key === "string" && /^[A-Za-z0-9._:-]{1,255}$/u.test(row.key) && !seen.has(row.key) &&
		scopes.includes(row.scope) && sha.test(row.casHash) && sha.test(row.templateHash) && sha.test(row.authorityHash),
	"CACHE_CONSUMER_INVALID");
	seen.add(row.key);
	check(row.namespace === expected.namespace && ["ecs", "eci"].includes(row.placement), "CACHE_PLACEMENT_UNKNOWN");
	check(row.sourceSha === expected.sourceSha && row.configHash === expected.configHash, "CACHE_CONSUMER_SOURCE_MISMATCH");
	const { pod } = row;
	check(pod && Array.isArray(pod.containers) && pod.containers.length > 0 &&
		(pod.initContainers === undefined || Array.isArray(pod.initContainers)), "CACHE_FINAL_TEMPLATE_MISSING");
	check(planHash(pod) === row.templateHash, "CACHE_TEMPLATE_CHANGED");

	const names = new Set<string>();
	const containers = [];
	for (const [kind, list] of [["main", pod.containers], ["init", pod.initContainers ?? []]] as const) {
		for (const [index, container] of list.entries()) {
			const { name, image } = container;
			check(typeof name === "string" && !names.has(name) && imagePattern.test(image), "CACHE_IMAGE_INVALID");
			names.add(name);
			let authority: NonNullable<ReturnType<typeof published.get>> | ImageAuthority;
			const released = published.get(image);
			if (released) {
				authority = released;
			} else {
				const evidence = row.imageAuthorities?.[image];
				check(evidence && ["deployment", "retained", "custom", "snapshot"].includes(evidence.kind) &&
					sha.test(evidence.evidenceHash) && commit.test(evidence.sourceSha) && evidence.configHash === expected.configHash,
				"CACHE_IMAGE_AUTHORITY_MISSING");
				authority = { kind: evidence.kind, evidenceHash: evidence.evidenceHash, sourceSha: evidence.sourceSha, configHash: evidence.configHash };
			}
			containers.push({ name, kind: kind === "main" && index > 0 ? "sidecar" : kind, image, digest: image.split("@")[1], authority });
		}
	}
	const images = [...new Set(containers.map(container => container.image))].sort();
	check(images.length <= maxImages, "CACHE_IMAGE_BUDGET_EXCEEDED");
	// Emit only image and identity evidence, without the original containers or configuration.
	return {
		key: row.key, scope: row.scope, casHash: row.casHash, authorityHash: row.authorityHash,
		templateHash: row.templateHash, placement: row.placement, containers, images,
	};
}

function checkGroupBudget(count: number, limit: number) {
	if (count > limit) throw Object.assign(new Error("CACHE_GROUP_BUDGET_EXCEEDED"), { requiredGroups: count, limit });
}

/** Compiles complete source-bound inventory and confirms it with a second normal enumeration. */
export async function produceConsumptionPlan({
	context, manifests, read, nodeInventory = [], preparation = [], maxGroups = 48, maxImages = 8,
}: PlanInput) {
	const expected = identity(context);
	check(Number.isSafeInteger(maxGroups) && maxGroups > 0 && maxGroups <= 48 &&
		Number.isSafeInteger(maxImages) && maxImages > 0 && maxImages <= 8, "CACHE_BUDGET_INVALID");
	check(Array.isArray(nodeInventory) && nodeInventory.length <= 10_000 && planHash(nodeInventory) === expected.nodeInventoryHash,
		"CACHE_NODE_IDENTITY_CHANGED");
	const published = publishedImages(manifests, expected.sourceSha);
	check(Array.isArray(preparation), "CACHE_PREPARATION_INVALID");
	const prepared = preparation.map(group => {
		check(Array.isArray(group) && group.length > 0 && group.every(image => imagePattern.test(image)), "CACHE_PREPARATION_INVALID");
		const images = [...new Set(group)].sort();
		check(images.length <= maxImages, "CACHE_IMAGE_BUDGET_EXCEEDED");
		return images;
	});
	checkGroupBudget(new Set(prepared.map(planHash)).size, maxGroups);

	const first = await read();
	check(first?.kind === "normal-consumption-inventory-v1" && first.status === "complete" &&
		first.enumerationComplete === true && first.truncated === false, "CACHE_INVENTORY_INCOMPLETE");
	check(planHash(identity(first.context)) === planHash(expected), "CACHE_CONTEXT_CHANGED");
	check(Array.isArray(first.consumers) && first.consumers.length <= 10_000 && Array.isArray(first.scope), "CACHE_INVENTORY_INVALID");
	checkScopes(first);
	const inventoryHash = planHash(first);
	const seen = new Set<string>();
	const consumers = first.consumers.map(row => projectConsumer(row, expected, published, seen, maxImages));
	const worker = manifests.platform.images.platformWorker;
	check(worker && consumers.some(row => row.images.includes(`${worker.repository}@${worker.digest}`)), "CACHE_WORKER_MISSING");

	const eciSets = [...consumers.filter(row => row.placement === "eci").map(row => row.images), ...prepared];
	const eci = [...new Map(eciSets.map(images => [planHash(images), images])).values()];
	checkGroupBudget(eci.length, maxGroups);
	const ecs = [...new Set(consumers.filter(row => row.placement === "ecs").flatMap(row => row.images))].sort();
	const last = await read();
	check(last && planHash(last) === inventoryHash, "CACHE_INVENTORY_CHANGED");
	const ecsNodes = nodeInventory.filter(node =>
		node.metadata.labels?.["kubernetes.io/arch"] === "amd64" &&
		classifyPlacement({ nodeName: node.metadata.name }, {}, nodeInventory) === "ecs",
	).map(node => ({ name: node.metadata.name, uid: node.metadata.uid }));
	check(!ecs.length || ecsNodes.length > 0, "CACHE_ECS_NODE_SCOPE_UNAVAILABLE");
	const plan = {
		schemaVersion: 1, kind: "consumption-plan-v1", context: expected,
		inventoryHash, manifestHashes: Object.fromEntries(Object.entries(manifests).map(([key, manifest]) => [key, planHash(manifest)])),
		consumers, ecs: { images: ecs, nodes: ecsNodes }, eci: { groups: eci, preparationHash: planHash(prepared) },
		scope: first.scope.map(({ kind, status, evidenceHash, enabled }) => ({
			kind, status, evidenceHash, ...(typeof enabled === "boolean" ? { enabled } : {}),
			consumerCount: consumers.filter(consumer => consumer.scope === kind).length,
		})),
	};
	return { ...plan, planHash: planHash(plan) };
}
