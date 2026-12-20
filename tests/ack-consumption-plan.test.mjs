import assert from "node:assert/strict";
import { test } from "node:test";
import {
	collectorPod,
	withCollector,
} from "../deploy/ack/consumption-collector.ts";
import {
	inventoryStages,
	parseInventoryDetail,
	safeInventoryDetail,
} from "../deploy/ack/consumption-diagnostics.ts";

const { produceConsumptionPlan, planHash } = await import(
	"../deploy/ack/consumption-plan.ts"
);
const source = "a".repeat(40);
const h = "b".repeat(64);
const image = (n) => ({
	repository: `ghcr.io/test/image-${n}`,
	digest: `sha256:${n.toString(16).padStart(64, "0")}`,
});
const ref = (i) => `${i.repository}@${i.digest}`;
function fixture() {
	const nodeInventory = [
		{
			metadata: {
				name: "node",
				uid: "uid",
				labels: {
					"kubernetes.io/arch": "amd64",
					"node.kubernetes.io/instance-type": "ecs.g6",
				},
			},
			spec: {},
		},
	];
	const context = {
		nodeInventoryHash: planHash(nodeInventory),
		publication: {
			repository: "AgoraIO-Extensions/agent-infra",
			runId: 1,
			attempt: 1,
		},
		sourceSha: source,
		helmCommit: source,
		producerHash: h,
		renderHash: h,
		valuesHash: h,
		configHash: planHash({
			helmHead: source,
			generatedHash: h,
			renderHash: h,
			producerHash: h,
		}),
		namespace: "test",
		namespaceUid: "ns-uid",
		clusterUid: "cluster-uid",
		release: "test",
		hosts: ["example.test"],
	};
	const manifests = Object.fromEntries(
		Object.entries({
			platform: [
				"platformApi",
				"platformWorker",
				"web",
				"enterpriseDirectorySync",
			],
			templates: ["codex", "claude", "opencode", "pi"],
			runtime: ["runtimeHost"],
		}).map(([key, roles], index) => [
			key,
			{
				schemaVersion: 1,
				commitSha: source,
				platform: "linux/amd64",
				images: Object.fromEntries(
					roles.map((role, i) => [role, image(index * 10 + i)]),
				),
			},
		]),
	);
	const consumers = Object.values(manifests).flatMap((m, index) =>
		Object.entries(m.images).map(([role, im]) => {
			const pod = {
				containers: [
					{
						name: "main",
						image: ref(im),
						env: [{ name: "PRIVATE", value: "never-export-this" }],
					},
				],
			};
			return {
				key: role,
				scope: index === 0 ? "worker" : "session",
				namespace: context.namespace,
				casHash: h,
				templateHash: planHash(pod),
				authorityHash: h,
				configHash: context.configHash,
				sourceSha: source,
				placement: index === 0 ? "ecs" : "eci",
				pod,
			};
		}),
	);
	const inventory = {
		kind: "normal-consumption-inventory-v1",
		status: "complete",
		enumerationComplete: true,
		truncated: false,
		context,
		consumers,
		scope: [
			"worker",
			"session",
			"custom",
			"snapshot",
			"reserve",
			"retained",
		].map((kind) => ({
			kind,
			status: ["worker", "session"].includes(kind) ? "enumerated" : "disabled",
			evidenceHash: h,
		})),
	};
	return {
		context,
		manifests,
		inventory,
		run: (read = async () => structuredClone(inventory), options = {}) =>
			produceConsumptionPlan({
				context,
				manifests,
				read,
				nodeInventory,
				...options,
			}),
	};
}

test("compiler includes main/init/sidecar sets, separates ECS and ECI and emits no raw Pod contents", async () => {
	const f = fixture();
	const row = f.inventory.consumers.at(-1);
	row.pod.initContainers = [
		{ name: "snapshot", image: row.pod.containers[0].image },
	];
	row.pod.containers.push({
		name: "sidecar",
		image: row.pod.containers[0].image,
	});
	row.templateHash = planHash(row.pod);
	const plan = await f.run();
	assert.equal(
		plan.planHash,
		"b5e6f2abf1ee8eac87c0638cd5e40d3f889ece8314c3550e14ce9a15e9cfcdb2",
	);
	assert.equal(plan.ecs.images.length, 4);
	assert.equal(plan.eci.groups.length, 5);
	assert.deepEqual(
		plan.consumers.at(-1).containers.map((c) => c.kind),
		["main", "sidecar", "init"],
	);
	assert.ok(!JSON.stringify(plan).includes("never-export-this"));
	assert.equal(plan.context.configHash, f.context.configHash);
});

test("PARTIAL, truncated, absent scopes and disabled scopes with consumers never produce a plan", async () => {
	for (const change of [
		(i) => (i.status = "PARTIAL"),
		(i) => (i.truncated = true),
		(i) => (i.enumerationComplete = false),
		(i) => i.scope.pop(),
		(i) => (i.scope[0].status = "disabled"),
	]) {
		const f = fixture();
		change(f.inventory);
		await assert.rejects(
			f.run(),
			/CACHE_(INVENTORY_INCOMPLETE|SCOPE_INCOMPLETE|SCOPE_CONFLICT)/u,
		);
	}
});

test("missing published Worker, unknown placement, missing authority and changed final templates are rejected", async () => {
	for (const change of [
		(i) => i.consumers.splice(1, 1),
		(i) => (i.consumers[0].placement = "unknown"),
		(i) => {
			i.consumers[0].pod.containers[0].image = ref(image(99));
			i.consumers[0].templateHash = planHash(i.consumers[0].pod);
		},
		(i) => (i.consumers[0].templateHash = "c".repeat(64)),
	]) {
		const f = fixture();
		change(f.inventory);
		await assert.rejects(f.run(), /CACHE_/u);
	}
});

test("old source and context/config drift are fatal", async () => {
	for (const change of [
		(f) => (f.manifests.platform.commitSha = "c".repeat(40)),
		(f) => (f.inventory.consumers[0].configHash = "d".repeat(64)),
		(f) =>
			(f.inventory.context = { ...f.context, namespaceUid: "replacement" }),
	]) {
		const f = fixture();
		change(f);
		await assert.rejects(
			f.run(),
			/CACHE_(RELEASE_SOURCE_MISMATCH|CONSUMER_SOURCE_MISMATCH|CONTEXT_CHANGED)/u,
		);
	}
});

test("re-enumeration rejects a new consumer, missing retained CAS or changed CAS", async () => {
	for (const change of [
		(i) => i.consumers.push({ ...i.consumers[0], key: "new" }),
		(i) => i.consumers.pop(),
		(i) => (i.consumers[0].casHash = "d".repeat(64)),
	]) {
		const f = fixture();
		let calls = 0;
		await assert.rejects(
			f.run(async () => {
				const i = structuredClone(f.inventory);
				if (calls++) change(i);
				return i;
			}),
			/CACHE_INVENTORY_CHANGED/u,
		);
	}
});

test("whole-group budget fails without dropping an ECI group", async () => {
	const f = fixture();
	await assert.rejects(
		f.run(undefined, { maxGroups: 4 }),
		/CACHE_GROUP_BUDGET_EXCEEDED/u,
	);
	assert.equal(f.inventory.consumers.length, 9);
});

test("ECI budget includes retained preparation sets and never silently removes one", async () => {
	const f = fixture();
	const preparation = Array.from({ length: 49 }, (_, n) => [
		ref(image(n + 100)),
	]);
	await assert.rejects(
		f.run(undefined, { preparation }),
		/CACHE_GROUP_BUDGET_EXCEEDED/u,
	);
	assert.equal(preparation.length, 49);
});

test("node scheduling evidence excludes untolerated virtual nodes; mixed or contradictory evidence stays unknown", async () => {
	const { classifyPlacement } = await import(
		"../deploy/ack/consumption-scheduling.ts"
	);
	const nodes = [
		{
			metadata: {
				name: "regular",
				labels: { "node.kubernetes.io/instance-type": "ecs.g6" },
			},
			spec: {},
		},
		{
			metadata: { name: "virtual", labels: { type: "virtual-kubelet" } },
			spec: { taints: [{ key: "virtual", effect: "NoSchedule" }] },
		},
	];
	assert.equal(classifyPlacement({}, {}, nodes), "ecs");
	assert.equal(
		classifyPlacement({ tolerations: [{ operator: "Exists" }] }, {}, nodes),
		"unknown",
	);
	assert.equal(classifyPlacement({ affinity: {} }, {}, nodes), "unknown");
	nodes[0].metadata.labels.type = "virtual-kubelet";
	assert.equal(classifyPlacement({}, {}, nodes), "unknown");
});

const { projectLiveConsumers } = await import(
	"../deploy/ack/consumption-live.ts"
);
test("live inventory binds controller ancestry and refuses unregistered Pods or missing same-digest init", () => {
	const f = fixture();
	const p = {
		containers: [{ name: "main", image: ref(image(0)) }],
		initContainers: [],
		nodeSelector: { type: "ecs" },
	};
	const root = {
		kind: "Deployment",
		name: "platform",
		uid: "d",
		rv: "1",
		owners: [],
		metadata: {},
		pod: p,
	};
	const rs = {
		...root,
		kind: "ReplicaSet",
		name: "rs",
		uid: "r",
		owners: ["d"],
		replicas: 1,
	};
	const child = {
		...root,
		kind: "Pod",
		name: "pod",
		uid: "p",
		owners: ["r"],
		pod: { ...p, nodeName: "node" },
	};
	const input = {
		live: [root, rs, child],
		declarations: [{ kind: "Deployment", name: "platform", pod: p }],
		coverage: { controllerUids: [], podUids: [] },
		normalConsumers: [],
		context: f.context,
		nodes: [
			{
				metadata: {
					name: "node",
					labels: { type: "ecs", "node.kubernetes.io/instance-type": "ecs.g6" },
				},
				spec: {},
			},
		],
		preparation: [],
	};
	assert.equal(projectLiveConsumers(input).length, 3);
	assert.throws(
		() =>
			projectLiveConsumers({
				...input,
				live: [
					...input.live,
					{ ...child, uid: "orphan", owners: [], name: "unknown" },
				],
			}),
		/CACHE_UNREGISTERED_CONSUMER/u,
	);
	assert.throws(
		() =>
			projectLiveConsumers({
				...input,
				live: [
					root,
					rs,
					{
						...child,
						pod: {
							...child.pod,
							initContainers: [{ name: "extra", image: ref(image(0)) }],
						},
					},
				],
			}),
		/CACHE_LIVE_TEMPLATE_CHANGED/u,
	);
	assert.throws(
		() =>
			projectLiveConsumers({
				...input,
				live: [root, { ...rs, owners: ["missing"] }, child],
			}),
		/CACHE_OWNER_CHAIN_UNKNOWN/u,
	);
});

test("retained infrastructure images need explicit frozen preparation and the same container repository", () => {
	const f = fixture();
	const now = ref(image(0));
	const old = now.replace(/0{64}$/u, "f".repeat(64));
	const declaration = {
		kind: "Pod",
		name: "pod",
		pod: { containers: [{ name: "main", image: now }] },
	};
	const row = {
		kind: "Pod",
		name: "pod",
		uid: "pod",
		rv: "1",
		owners: [],
		metadata: {},
		pod: {
			containers: [{ name: "main", image: old }],
			nodeSelector: { type: "ecs" },
		},
	};
	const input = {
		live: [row],
		declarations: [declaration],
		coverage: { controllerUids: [], podUids: [] },
		normalConsumers: [],
		context: f.context,
		nodes: [
			{
				metadata: {
					name: "node",
					labels: { type: "ecs", "node.kubernetes.io/instance-type": "ecs.g6" },
				},
				spec: {},
			},
		],
		preparation: [],
	};
	assert.throws(
		() => projectLiveConsumers(input),
		/CACHE_LIVE_IMAGE_UNAPPROVED/u,
	);
	assert.equal(
		projectLiveConsumers({ ...input, preparation: [[old]] }).length,
		1,
	);
});

test("rolling parent Pod may match retained projection while its controller holds candidate", () => {
	const f = fixture();
	const old = {
		containers: [{ name: "main", image: ref(image(1)) }],
		initContainers: [],
	};
	const next = {
		containers: [{ name: "main", image: ref(image(2)) }],
		initContainers: [],
	};
	const parent = {
		kind: "Deployment",
		name: "app",
		uid: "app",
		rv: "2",
		owners: [],
		metadata: {},
		pod: next,
	};
	const live = {
		kind: "Pod",
		name: "old",
		uid: "old",
		rv: "1",
		owners: ["app"],
		metadata: {},
		pod: { ...old, nodeSelector: { type: "ecs" } },
	};
	const normal = [
		{
			key: "parent:id:verified:app",
			scope: "custom",
			pod: old,
			casHash: h,
			imageAuthorities: {},
		},
	];
	const input = {
		live: [parent, live],
		declarations: [],
		coverage: { controllerUids: ["app"], podUids: [] },
		normalConsumers: normal,
		context: f.context,
		nodes: [
			{
				metadata: {
					name: "ecs",
					labels: { type: "ecs", "node.kubernetes.io/instance-type": "ecs.g6" },
				},
				spec: {},
			},
		],
		preparation: [],
	};
	assert.equal(projectLiveConsumers(input).length, 1);
	assert.throws(
		() => projectLiveConsumers({ ...input, normalConsumers: [] }),
		/CACHE_RUNTIME_POD_IDENTITY_UNKNOWN/u,
	);
});
const template = {
	spec: {
		securityContext: { runAsNonRoot: true },
		containers: [
			{
				name: "platform-worker",
				image: "worker@sha256:fake",
				env: [],
				volumeMounts: [],
			},
		],
		volumes: [],
	},
};
test("collector has a separate hard memory budget and cannot join business selectors", () => {
	const p = collectorPod(template, "test", "reader");
	assert.equal(p.spec.containers[0].resources.limits.memory, "1Gi");
	assert.equal(p.spec.activeDeadlineSeconds, 180);
	assert.notEqual(p.metadata.labels["app.kubernetes.io/name"], "agent-infra");
	assert.notEqual(
		p.metadata.labels["app.kubernetes.io/component"],
		"platform-worker",
	);
	assert.equal(p.spec.automountServiceAccountToken, false);
});
test("collector OOM stops before collection and cleanup is UID conditional", async () => {
	const calls = [];
	let read = false;
	const kc = (a, b) => {
		calls.push({ a, b: b ? JSON.parse(b) : null });
		if (a[0] === "create")
			return JSON.stringify({ metadata: { uid: "original" } });
		if (a.includes("get"))
			return JSON.stringify({
				metadata: { uid: "original" },
				status: {
					phase: "Failed",
					containerStatuses: [
						{ state: { terminated: { reason: "OOMKilled", exitCode: 137 } } },
					],
				},
			});
		return "{}";
	};
	await assert.rejects(
		withCollector({ kc, template, namespace: "test" }, async () => {
			read = true;
		}),
		/CACHE_COLLECTOR_FAILED/u,
	);
	assert.equal(read, false);
	assert.deepEqual(calls.at(-1).b.preconditions, { uid: "original" });
});

test("cache planning cannot mount the automatic publication credential", () => {
	const source = structuredClone(template);
	source.spec.volumes = [
		{
			name: "template-publication",
			secret: { secretName: "publication-authority" },
		},
		{ name: "worker-configuration", secret: { secretName: "worker-config" } },
	];
	source.spec.containers[0].volumeMounts = source.spec.volumes.map(
		({ name }) => ({ name, mountPath: `/test/${name}`, readOnly: true }),
	);
	const { spec } = collectorPod(source, "test", "reader");
	assert.deepEqual(
		spec.volumes.map((v) => v.name),
		["worker-configuration"],
	);
	assert.deepEqual(
		spec.containers[0].volumeMounts.map((m) => m.name),
		["worker-configuration"],
	);
	assert.ok(
		spec.containers[0].env.some(
			(e) =>
				e.name === "AGENT_INFRA_CACHE_PLAN_COLLECTOR" && e.value === "true",
		),
	);
});
test("detail transport rejects private constructor names, unrecognized code formats and extra fields", () => {
	class SecretConstructor extends Error {}
	const e = new SecretConstructor("secret");
	e.code = "credential/path:secret";
	assert.deepEqual(safeInventoryDetail("private-stage", e), {
		stage: "ENTRY",
		errorType: "OTHER",
		code: "UNRECOGNIZED",
	});
	for (const code of [
		"42501",
		"ERR_INVALID_URL",
		"CACHE_NORMAL_SESSION_UNAVAILABLE",
		"MODULE_NOT_FOUND",
	])
		assert.equal(safeInventoryDetail("CATALOG", { code }).code, code);
	for (const v of [
		{ stage: "CATALOG", errorType: "SecretConstructor", code: "42501" },
		{ stage: "private-stage", errorType: "Error", code: "42501" },
		{ stage: "CATALOG", errorType: "Error", code: "secret/code" },
		{ stage: "CATALOG", errorType: "Error", code: "42501", message: "secret" },
	])
		assert.equal(
			parseInventoryDetail(`CACHE_NORMAL_DETAIL ${JSON.stringify(v)}`),
			null,
		);
	class WorkloadKubernetesError extends Error {}
	assert.equal(
		safeInventoryDetail("RESOURCE_POLICY", new WorkloadKubernetesError())
			.errorType,
		"WorkloadKubernetesError",
	);
	assert.equal(parseInventoryDetail("private text"), null);
});

test("standalone detail snapshots constructor, name and code once and falls back on accessor errors", () => {
	for (const field of ["constructor", "code"]) {
		assert.deepEqual(
			safeInventoryDetail(
				"CATALOG",
				Object.defineProperty({}, field, {
					get() {
						throw Error("PRIVATE_GETTER_CANARY");
					},
				}),
			),
			{ stage: "CATALOG", errorType: "OTHER", code: "UNRECOGNIZED" },
		);
	}
	let constructors = 0;
	let names = 0;
	let codes = 0;
	const error = {
		get constructor() {
			constructors++;
			return {
				get name() {
					return ++names === 1 ? "TypeError" : "PRIVATE_GETTER_CANARY";
				},
			};
		},
		get code() {
			return ++codes === 1 ? "42501" : "PRIVATE_GETTER_CANARY";
		},
	};
	assert.deepEqual(safeInventoryDetail("CATALOG", error), {
		stage: "CATALOG",
		errorType: "TypeError",
		code: "42501",
	});
	assert.deepEqual([constructors, names, codes], [1, 1, 1]);
});

test("each allowlisted Worker diagnostic stage round trips without the original exception", () => {
	for (const stage of inventoryStages) {
		const detail = safeInventoryDetail(
			stage,
			new TypeError("private exception"),
		);
		const line = `CACHE_NORMAL_DETAIL ${JSON.stringify(detail)}`;
		assert.deepEqual(detail, {
			stage,
			errorType: "TypeError",
			code: "UNRECOGNIZED",
		});
		assert.equal(parseInventoryDetail(line), line);
	}
});

test("a second enumeration cannot turn a modified first inventory into a valid plan", async () => {
	const f = fixture();
	let reads = 0;
	await assert.rejects(
		f.run(async () => {
			if (++reads === 2) f.inventory.consumers[0].casHash = "f".repeat(64);
			return f.inventory;
		}),
		/CACHE_INVENTORY_CHANGED/u,
	);
	assert.equal(reads, 2);
});

test("a bad node inventory and absent ECS placement evidence prevent a success plan", async () => {
	const f = fixture();
	await assert.rejects(
		f.run(undefined, { nodeInventory: [] }),
		/CACHE_NODE_IDENTITY_CHANGED/u,
	);
	f.context.nodeInventoryHash = planHash([]);
	await assert.rejects(
		f.run(undefined, { nodeInventory: [] }),
		/CACHE_ECS_NODE_SCOPE_UNAVAILABLE/u,
	);
});

test("budget errors report the actual group count and do not start an inventory read", async () => {
	const f = fixture();
	const preparation = Array.from({ length: 49 }, (_, index) => [
		ref(image(index + 100)),
	]);
	await assert.rejects(
		f.run(() => assert.fail("over-budget preparation reached inventory"), {
			preparation,
		}),
		{
			message: "CACHE_GROUP_BUDGET_EXCEEDED",
			requiredGroups: 49,
			limit: 48,
		},
	);
});

test("collector times out with a UID precondition and never reads a pending Pod", async () => {
	let time = 0;
	const deletes = [];
	await assert.rejects(
		withCollector(
			{
				template,
				namespace: "test",
				now: () => time,
				sleep: async (ms) => {
					time += ms;
				},
				kc(args, input) {
					if (args[0] === "create") return '{"metadata":{"uid":"original"}}';
					if (args[0] === "delete") deletes.push(JSON.parse(input));
					return '{"metadata":{"uid":"original"},"status":{"phase":"Pending"}}';
				},
			},
			() => assert.fail("pending collector was used"),
		),
		/CACHE_COLLECTOR_TIMEOUT/u,
	);
	assert.equal(time, 60_000);
	assert.deepEqual(deletes, [
		{
			apiVersion: "v1",
			kind: "DeleteOptions",
			preconditions: { uid: "original" },
			propagationPolicy: "Background",
		},
	]);
});

test("unknown creation is not retried or cleaned up by collector name", async () => {
	const operations = [];
	await assert.rejects(
		withCollector(
			{
				template,
				namespace: "test",
				kc(args) {
					operations.push(args[0]);
					return '{"metadata":{}}';
				},
			},
			() => assert.fail("unknown collector was used"),
		),
		/CACHE_COLLECTOR_CREATE_UNKNOWN/u,
	);
	assert.deepEqual(operations, ["create"]);
});

test("boundary drift and a replacement collector cannot enter normal enumeration", async () => {
	for (const [uid, memory, error] of [
		["replacement", "1Gi", "CACHE_COLLECTOR_IDENTITY_CHANGED"],
		["original", "2Gi", "CACHE_COLLECTOR_BOUNDARY_CHANGED"],
	]) {
		const deletes = [];
		await assert.rejects(
			withCollector(
				{
					template,
					namespace: "test",
					kc(args, input) {
						if (args[0] === "create") return '{"metadata":{"uid":"original"}}';
						if (args[0] === "delete") deletes.push(JSON.parse(input));
						return JSON.stringify({
							metadata: {
								uid,
								labels: {
									"app.kubernetes.io/name": "agent-infra-cache-collector",
								},
							},
							spec: { containers: [{ resources: { limits: { memory } } }] },
							status: { containerStatuses: [{ ready: true }] },
						});
					},
				},
				() => assert.fail("unexpected collector was used"),
			),
			{ message: error },
		);
		assert.equal(deletes.length, 1);
		assert.deepEqual(deletes[0].preconditions, { uid: "original" });
	}
});

test("collector cleanup failure keeps an otherwise successful read from becoming a plan", async () => {
	await assert.rejects(
		withCollector(
			{
				template,
				namespace: "test",
				kc(args) {
					if (args[0] === "create") return '{"metadata":{"uid":"original"}}';
					if (args[0] === "delete") throw new Error("CLEANUP_FAILED");
					return JSON.stringify({
						metadata: {
							uid: "original",
							labels: {
								"app.kubernetes.io/name": "agent-infra-cache-collector",
							},
						},
						spec: {
							containers: [{ resources: { limits: { memory: "1Gi" } } }],
						},
						status: { containerStatuses: [{ ready: true }] },
					});
				},
			},
			({ container, uid }) => {
				assert.equal(container, "collector");
				assert.equal(uid, "original");
				return "successful inventory";
			},
		),
		/CLEANUP_FAILED/u,
	);
});
