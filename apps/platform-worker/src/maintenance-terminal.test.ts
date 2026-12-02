import { randomUUID } from "node:crypto";
import type { KubernetesObject, V1Job, V1Pod } from "@kubernetes/client-node";
import { describe, expect, it, vi } from "vitest";
import { fakeKubernetesApi } from "./kubernetes.fixture.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import { createSessionMaintenanceViews } from "./maintenance-session-view.js";
import {
	maintenanceWorkload,
	prepareMaintenancePod,
	provisionMaintenancePod,
} from "./maintenance-terminal-workload.js";

async function readyMaintenanceFixture(
	eci?: string,
	provider?: string,
	compute?: "acs",
) {
	const { client, resources } = fakeKubernetesApi();
	const options = {
		directoryId: randomUUID(),
		namespace: client.namespace,
		image: `registry.example.test/maintenance@sha256:${"a".repeat(64)}`,
		storageClass: "agent-nas",
		placement: {
			architecture: "amd64",
			legacyUnplaced: "reject",
			...(compute ? { compute } : {}),
		} as const,
	};
	const { pod, policy } = maintenanceWorkload(options);
	if (!pod.metadata || !pod.spec) throw new Error("Missing maintenance Pod");
	pod.spec.nodeName = "virtual-kubelet-zone";
	pod.metadata.annotations = {
		...pod.metadata.annotations,
		...(eci ? { "k8s.aliyun.com/eci-instance-id": eci } : {}),
		...(provider ? { "alibabacloud.com/instance-id": provider } : {}),
	};
	pod.status = {
		phase: "Running",
		containerStatuses: [
			{
				name: "maintenance",
				ready: true,
				image: options.image,
				imageID: options.image,
				restartCount: 0,
			},
		],
	};
	const live = await client.create(pod);
	return { client, resources, options, live, policy };
}

describe("creator maintenance without a Conversation", () => {
	it("requests the deployment's ACS compute only on the maintenance Pod", async () => {
		const { options } = await readyMaintenanceFixture(
			undefined,
			"acs-test123",
			"acs",
		);
		const { pod, claim, policy } = maintenanceWorkload(options);
		expect(pod.metadata?.labels).toMatchObject({
			"alibabacloud.com/acs": "true",
			"alibabacloud.com/compute-class": "general-purpose",
			"alibabacloud.com/compute-qos": "default",
		});
		expect(pod.metadata?.annotations).toMatchObject({
			"network.alibabacloud.com/enable-network-policy-agent": "true",
			"agent-infra.agora.io/agent-workload-placement": "acs:amd64",
		});
		expect(policy.spec?.podSelector?.matchLabels).toEqual(
			claim.metadata?.labels,
		);
		expect(claim.metadata?.labels).not.toHaveProperty("alibabacloud.com/acs");
		expect(policy.spec).toMatchObject({
			policyTypes: ["Ingress", "Egress"],
			ingress: [],
			egress: [],
		});
	});

	it("provisions the actual ACS Pod and keeps the release's interactive admission", async () => {
		const { client, options, live, resources } = await readyMaintenanceFixture(
			undefined,
			"acs-test123",
			"acs",
		);
		const name = live.metadata?.name;
		if (!name) throw new Error("Missing Pod name");
		resources.delete(`Pod/${name}`);
		const read = client.read.bind(client);
		client.read = async (kind, resourceName) => {
			const pod = resources.get(`Pod/${resourceName}`) as V1Pod | undefined;
			if (kind === "Pod" && pod?.metadata && pod.spec && !pod.status) {
				pod.spec.nodeName = "virtual-kubelet-zone";
				pod.metadata.annotations = {
					...pod.metadata.annotations,
					"alibabacloud.com/instance-id": "acs-test123",
				};
				pod.status = live.status;
			}
			return read(kind, resourceName);
		};
		const created = await provisionMaintenancePod(
			client,
			options,
			AbortSignal.timeout(7000),
		);
		expect(created.metadata?.uid).toBeTruthy();
		expect(created.metadata?.uid).not.toEqual(live.metadata?.uid);
		expect(
			created.metadata?.annotations?.["alibabacloud.com/instance-id"],
		).toBe("acs-test123");
		await expect(
			prepareMaintenancePod(client, options, AbortSignal.timeout(2000)),
		).rejects.toThrow("ACS maintenance isolation evidence is required");
	});

	it("admits a new ACS maintenance Pod with this deployment's measured isolation", async () => {
		const { client, options, live, resources } = await readyMaintenanceFixture(
			undefined,
			"acs-newcase",
			"acs",
		);
		const workerServiceAccountUid = randomUUID();
		resources.set("ServiceAccount/agent-infra-worker", {
			apiVersion: "v1",
			kind: "ServiceAccount",
			metadata: {
				namespace: options.namespace,
				name: "agent-infra-worker",
				uid: workerServiceAccountUid,
			},
		});
		const pod = `maint-${randomUUID()}`;
		const names = [pod, "qa-peer"];
		const now = Date.now();
		const at = new Date(now).toISOString();
		const evidence = {
			clusterUid: randomUUID(),
			namespace: options.namespace,
			workerServiceAccountUid,
			nodeUid: randomUUID(),
			release: "agent-infra",
			image: options.image,
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			policy: {
				uid: randomUUID(),
				spec: maintenanceWorkload({ ...options, directoryId: pod.slice(6) })
					.policy.spec,
			},
			observation: {
				namespaceUid: randomUUID(),
				at,
				pods: names.map((name, i) => ({
					name,
					role: i === 0 ? "maintenance" : "control",
					uid: randomUUID(),
					compute: `acs-case${i}`,
					node: "virtual-kubelet-zone",
					imageId: options.image,
				})),
				policy: { uid: "", resourceVersion: "1" },
				port: 8080,
				final: { at, policyUid: "", temporaryPolicyAbsent: true },
				trials: (["allow", "deny", "recovery"] as const).map(
					(phase, index) => ({
						phase,
						at: new Date(now - 3000 + 1000 * index).toISOString(),
						temporaryPolicyUid: phase === "deny" ? null : randomUUID(),
						checks: names.flatMap((from) =>
							names.map((to) => ({
								from,
								to,
								clientExit: 0,
								observed:
									phase === "deny" &&
									from !== to &&
									(from === pod || to === pod)
										? "QA_TIMEOUT"
										: "reachable",
							})),
						),
					}),
				),
			},
		};
		evidence.observation.policy.uid = evidence.policy.uid;
		evidence.observation.final.policyUid = evidence.policy.uid;
		const ready = () =>
			prepareMaintenancePod(
				client,
				{ ...options, maintenanceAcsNetworkEvidence: evidence },
				AbortSignal.timeout(1000),
			);
		await expect(ready()).resolves.toMatchObject({
			metadata: { uid: live.metadata?.uid },
		});
		const otherNode = structuredClone(evidence);
		otherNode.nodeUid = randomUUID();
		const otherSample = otherNode.observation.pods[0];
		if (!otherSample) throw new Error("Missing other node sample");
		otherSample.node = "virtual-kubelet-other";
		otherSample.uid = randomUUID();
		otherSample.compute = "acs-othernode";
		const openOnActualNode = (proofs: (typeof evidence)[]) =>
			prepareMaintenancePod(
				client,
				{ ...options, maintenanceAcsNetworkEvidence: proofs },
				AbortSignal.timeout(1000),
			);
		await expect(
			openOnActualNode([otherNode, evidence]),
		).resolves.toMatchObject({
			metadata: { uid: live.metadata?.uid },
		});
		for (const proofs of [[], [otherNode], [evidence, evidence]])
			await expect(openOnActualNode(proofs)).rejects.toThrow();
		const expired = {
			...evidence,
			expiresAt: new Date(now - 1000).toISOString(),
		};
		await expect(openOnActualNode([expired, otherNode])).rejects.toThrow();
		for (const field of [
			"workerServiceAccountUid",
			"release",
			"namespace",
			"image",
			"expiresAt",
		] as const) {
			const original = evidence[field];
			Object.assign(evidence, {
				[field]:
					field === "expiresAt"
						? new Date(now - 1000).toISOString()
						: randomUUID(),
			});
			await expect(ready()).rejects.toThrow();
			Object.assign(evidence, { [field]: original });
		}
		const sample = evidence.observation.pods[0];
		if (!sample) throw new Error("Missing maintenance sample");
		for (const field of ["role", "node", "imageId"] as const) {
			const original = sample[field];
			sample[field] = "different";
			await expect(ready()).rejects.toThrow();
			sample[field] = original;
		}
		await client.create({
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata: { namespace: options.namespace, name: "overlap" },
			spec: {
				podSelector: {
					matchExpressions: [
						{
							key: "app.kubernetes.io/component",
							operator: "In",
							values: ["agent-maintenance"],
						},
					],
				},
				ingress: [{}],
			},
		} as import("@kubernetes/client-node").V1NetworkPolicy);
		await expect(ready()).rejects.toThrow("network policy mismatch");
		resources.delete("NetworkPolicy/overlap");
		for (const trial of evidence.observation.trials) {
			const inbound = trial.checks.find((c) => c.to === pod && c.from !== pod);
			const outbound = trial.checks.find((c) => c.from === pod && c.to !== pod);
			if (!inbound || !outbound) throw new Error("Missing maintenance path");
			for (const check of [inbound, outbound]) {
				const original = check.observed;
				check.observed = original === "reachable" ? "QA_TIMEOUT" : "reachable";
				await expect(ready()).rejects.toThrow();
				check.observed = original;
			}
		}
		evidence.observation.final.temporaryPolicyAbsent = false;
		await expect(ready()).rejects.toThrow();
	});

	it("rejects a new ACS maintenance request when the cloud assigned ECI", async () => {
		const { client, options } = await readyMaintenanceFixture(
			"eci-test123",
			"eci-test123",
			"acs",
		);
		await expect(
			provisionMaintenancePod(client, options, AbortSignal.timeout(2000)),
		).rejects.toThrow("admitted ACS placement");
	});

	it("retries ACS creation on the requested compute after admission changed the first Pod", async () => {
		const { client, options, live, resources } = await readyMaintenanceFixture(
			undefined,
			"acs-test123",
			"acs",
		);
		const name = live.metadata?.name;
		if (!name) throw new Error("Missing test Pod");
		resources.delete(`Pod/${name}`);
		const create = client.create.bind(client);
		const createdUids: string[] = [];
		client.create = async (resource) => {
			if (resource.kind === "Pod") {
				const target = resource as V1Pod;
				if (!target.metadata || !target.spec)
					throw new Error("Missing test Pod");
				if (createdUids.length === 0)
					delete target.metadata.annotations?.[
						"agent-infra.agora.io/agent-workload-placement"
					];
				target.metadata.annotations = {
					...target.metadata.annotations,
					"alibabacloud.com/instance-id": "acs-test123",
				};
				target.spec.nodeName = "virtual-kubelet-zone";
				target.status = live.status;
			}
			const created = await create(resource);
			if (created.kind === "Pod" && created.metadata?.uid)
				createdUids.push(created.metadata.uid);
			return created;
		};
		await expect(
			provisionMaintenancePod(client, options, AbortSignal.timeout(2000)),
		).rejects.toThrow("Invalid maintenance Pod placement");
		expect(resources.has(`Pod/${name}`)).toBe(false);
		const ready = await provisionMaintenancePod(
			client,
			options,
			AbortSignal.timeout(2000),
		);
		expect(createdUids).toHaveLength(2);
		expect(createdUids[0]).not.toBe(createdUids[1]);
		expect(ready.metadata?.uid).toBe(createdUids[1]);
	});

	it.each(["annotation", "label"] as const)(
		"requires the ACS activation %s on the observed Pod",
		async (field) => {
			const { client, options, live } = await readyMaintenanceFixture(
				undefined,
				"acs-test123",
				"acs",
			);
			if (field === "annotation")
				delete live.metadata?.annotations?.[
					"network.alibabacloud.com/enable-network-policy-agent"
				];
			else delete live.metadata?.labels?.["alibabacloud.com/acs"];
			await client.replace(live);
			await expect(
				provisionMaintenancePod(client, options, AbortSignal.timeout(2000)),
			).rejects.toThrow("Invalid maintenance Pod placement");
		},
	);

	it.each(["create reply", "delete conflict"] as const)(
		"never adopts a new ECI Pod with a missing placement record after %s",
		async (unknown) => {
			const { client, options, live, resources } =
				await readyMaintenanceFixture("eci-test123");
			const name = live.metadata?.name;
			if (!name) throw new Error("Missing test Pod");
			resources.delete(`Pod/${name}`);
			const create = client.create.bind(client);
			client.create = async (object) => {
				if (object.kind !== "Pod") return create(object);
				const requested = object as V1Pod;
				if (!requested.metadata || !requested.spec)
					throw new Error("Missing Pod");
				delete requested.metadata.annotations?.[placementKey];
				requested.metadata.annotations = {
					...requested.metadata.annotations,
					"k8s.aliyun.com/eci-instance-id": "eci-test123",
				};
				requested.spec.nodeName = "virtual-kubelet-zone";
				requested.status = live.status;
				const saved = await create(object);
				if (unknown === "create reply") throw new Error("Lost create response");
				return saved;
			};
			if (unknown === "delete conflict")
				client.delete = async () => {
					throw new Error("Delete version conflict");
				};
			await expect(
				prepareMaintenancePod(client, options, AbortSignal.timeout(3000)),
			).rejects.toThrow();
			await expect(
				prepareMaintenancePod(client, options, AbortSignal.timeout(3000)),
			).rejects.toThrow();
		},
	);

	it.each([
		["ready", undefined, "acs-test123"],
		["pending", undefined, undefined],
		["unready", undefined, "acs-test123"],
		["misplaced", "eci-test123", "eci-test123"],
		["unidentified", undefined, undefined],
		["previous image", undefined, "acs-test123"],
		["previous idle timeout", undefined, "acs-test123"],
		["previous image and idle timeout", undefined, "acs-test123"],
	] as const)(
		"restores ECI access after an ACS maintenance Pod (%s)",
		async (phase, eciInstance, providerInstance) => {
			const { client, options, live } = await readyMaintenanceFixture(
				eciInstance,
				providerInstance,
				"acs",
			);
			const name = live.metadata?.name;
			if (!name || !live.spec?.containers[0]) throw new Error("Missing Pod");
			live.spec.containers[0].args = ["0"];
			const before = structuredClone(live.status);
			if (phase === "pending") {
				live.status = { phase: "Pending" };
				delete live.spec.nodeName;
			} else if (phase === "unready" && live.status?.containerStatuses?.[0]) {
				live.status.containerStatuses[0].ready = false;
			}
			await client.replace(live);
			const acs = { ...options, idleMs: null };
			const source = maintenanceWorkload(acs);
			const claim = await client.create(source.claim);
			const policy = await client.create(source.policy);
			const create = client.create.bind(client);
			client.create = async (object) => {
				if (object.kind === "Pod") {
					const replacement = object as V1Pod;
					if (!replacement.metadata || !replacement.spec)
						throw new Error("Missing Pod");
					replacement.spec.nodeName = "virtual-kubelet-zone";
					replacement.metadata.annotations = {
						...replacement.metadata.annotations,
						"k8s.aliyun.com/eci-instance-id": "eci-replacement",
					};
					replacement.status = before;
				}
				return create(object);
			};
			const eci = {
				...acs,
				image: phase.includes("previous image")
					? `registry.example.test/maintenance@sha256:${"b".repeat(64)}`
					: acs.image,
				idleMs: phase.includes("idle timeout") ? 1_800_000 : acs.idleMs,
				placement: { ...acs.placement, compute: "eci" as const },
			};
			const prepared = await prepareMaintenancePod(
				client,
				eci,
				AbortSignal.timeout(2400),
			);
			expect(prepared.metadata?.uid).not.toBe(live.metadata?.uid);
			expect(prepared.spec?.containers[0]).toMatchObject({
				image: eci.image,
				args: [String(eci.idleMs ?? 0)],
			});
			const reconnected = await prepareMaintenancePod(
				client,
				eci,
				AbortSignal.timeout(2400),
			);
			expect(reconnected.metadata?.uid).toBe(prepared.metadata?.uid);
			expect(
				prepared.metadata?.annotations?.["k8s.aliyun.com/eci-instance-id"],
			).toBe("eci-replacement");
			expect(
				(await client.read("PersistentVolumeClaim", name))?.metadata?.uid,
			).toBe(claim?.metadata?.uid);
			expect((await client.read("NetworkPolicy", name))?.metadata?.uid).toBe(
				policy?.metadata?.uid,
			);
		},
	);

	it("keeps the configured image and idle timer checks on an active ECI Pod", async () => {
		const { client, options, live } =
			await readyMaintenanceFixture("eci-test123");
		const name = live.metadata?.name;
		if (!name) throw new Error("Missing Pod");
		for (const change of [
			{ image: `registry.example.test/maintenance@sha256:${"b".repeat(64)}` },
			{ idleMs: null },
		]) {
			await expect(
				prepareMaintenancePod(
					client,
					{ ...options, ...change },
					AbortSignal.timeout(2000),
				),
			).rejects.toThrow("Maintenance Pod differs from its deployment");
			expect((await client.read("Pod", name))?.metadata?.uid).toBe(
				live.metadata?.uid,
			);
		}
	});

	it("reconnects to a retained legacy ECI shell after the new deployment selects ACS", async () => {
		const { client, options, live } =
			await readyMaintenanceFixture("eci-test123");
		delete live.metadata?.annotations?.[
			"agent-infra.agora.io/agent-workload-placement"
		];
		// The older Worker did not set a Pod OS or record placement.
		if (live.spec) delete live.spec.os;
		await client.replace(live);
		const changed = {
			...options,
			placement: { ...options.placement, compute: "acs" as const },
		};
		await expect(
			prepareMaintenancePod(client, changed, AbortSignal.timeout(2000)),
		).resolves.toMatchObject({
			metadata: { uid: live.metadata?.uid },
		});
	});

	it.each([
		["ECI", "eci-test123", undefined, true],
		["ACS", undefined, "acs-test123", false],
		["unidentified", undefined, undefined, false],
		["invalid ECI identity", "invalid", undefined, false],
		["conflicting providers", "eci-test123", "acs-test123", false],
	] as const)(
		"checks a ready %s Pod against its admitted ECI placement",
		async (_name, eci, provider, admitted) => {
			const { client, options, live } = await readyMaintenanceFixture(
				eci,
				provider,
			);
			const prepared = prepareMaintenancePod(
				client,
				options,
				AbortSignal.timeout(2000),
			);
			if (admitted)
				await expect(prepared).resolves.toMatchObject({
					metadata: { uid: live.metadata?.uid },
				});
			else
				await expect(prepared).rejects.toThrow(
					"Maintenance Pod compute does not match admitted ECI placement",
				);
		},
	);

	it("keeps the creator terminal on the compute covered by its release", async () => {
		const { client, options } = await readyMaintenanceFixture(
			undefined,
			"acs-test123",
		);
		await expect(
			prepareMaintenancePod(
				client,
				{
					...options,
					placement: { ...options.placement, compute: "acs" },
				},
				AbortSignal.timeout(2000),
			),
		).rejects.toThrow(
			"Maintenance Pod compute does not match admitted ECI placement",
		);
	});

	it.each(["absent", "different", "additional"] as const)(
		"matches the ready Pod to every policy selector label (%s)",
		async (change) => {
			const { client, options, live } =
				await readyMaintenanceFixture("eci-test123");
			const labels = live.metadata?.labels;
			if (!labels) throw new Error("Missing maintenance labels");
			const agent = "agent-infra.agora.io/agent";
			if (change === "absent") delete labels[agent];
			if (change === "different") labels[agent] = "other-agent";
			if (change === "additional")
				labels["provider.example.test/zone"] = "zone-a";
			await client.replace(live);
			const ready = prepareMaintenancePod(
				client,
				options,
				AbortSignal.timeout(2000),
			);
			if (change === "additional")
				await expect(ready).resolves.toMatchObject({
					metadata: { uid: live.metadata?.uid },
				});
			else
				await expect(ready).rejects.toThrow(
					"Maintenance network policy mismatch",
				);
		},
	);

	it.each(["removed", "replaced", "terminating", "selector changed"] as const)(
		"requires the original maintenance policy when the Pod becomes ready (%s)",
		async (change) => {
			const { client, resources, options, policy } =
				await readyMaintenanceFixture("eci-test123");
			const original = await client.create(policy);
			const read = client.read.bind(client);
			client.read = async (kind, name) => {
				if (kind === "Pod") {
					const key = `NetworkPolicy/${name}`;
					if (change === "removed") resources.delete(key);
					else {
						const changed = structuredClone(original);
						if (!changed.metadata || !changed.spec)
							throw new Error("Missing test policy");
						if (change === "replaced") changed.metadata.uid = "another-uid";
						if (change === "terminating")
							changed.metadata.deletionTimestamp = new Date();
						if (change === "selector changed") changed.spec.podSelector = {};
						resources.set(key, changed);
					}
				}
				return read(kind, name);
			};
			await expect(
				prepareMaintenancePod(client, options, AbortSignal.timeout(2000)),
			).rejects.toThrow("Maintenance network policy mismatch");
		},
	);

	it("mounts only the Agent directory and temporary storage in a credential-free Pod", () => {
		const workload = maintenanceWorkload({
			directoryId: "ccff9c1e-b70e-4a8d-8d3b-99cfd28a7422",
			namespace: "agents",
			image: `registry.example.test/maintenance@sha256:${"a".repeat(64)}`,
			storageClass: "agent-nas",
		});
		expect(workload.pod.spec?.automountServiceAccountToken).toBe(false);
		expect(workload.pod.spec?.containers).toHaveLength(1);
		expect(workload.pod.spec?.containers[0]?.workingDir).toBe("/deployment");
		expect(workload.pod.spec?.volumes).toEqual([
			{
				name: "deployment",
				persistentVolumeClaim: { claimName: workload.claim.metadata?.name },
			},
			{ name: "tmp", emptyDir: {} },
		]);
		expect(workload.claim.spec?.accessModes).toEqual(["ReadWriteMany"]);
		expect(workload.policy.spec?.egress).toEqual([]);
		expect(workload.policy.spec?.ingress).toEqual([]);
	});
});

type SnapshotCompute = "eci" | "acs" | undefined;
const placementKey = "agent-infra.agora.io/agent-workload-placement";
type LegacyPolicy = "reject" | "retain-until-lifecycle";

async function snapshotFixture(
	original: SnapshotCompute,
	published: boolean,
	project?: "opencode",
) {
	const { client, seed, writes, loseNextDelete } = fakeKubernetesApi();
	const scope = {
		agentId: "first-agent",
		sessionId: "session",
		sandboxId: randomUUID(),
	};
	const directoryId = randomUUID();
	const digest = "c".repeat(64);
	const recordMaintenanceView = vi.fn(async () => {});
	let receipt: { claimUid: string; digest: string } | null = null;
	const views = (
		compute: SnapshotCompute,
		legacyUnplaced: LegacyPolicy = "reject",
	) =>
		createSessionMaintenanceViews(
			client,
			{
				namespace: client.namespace,
				image: `registry.test/runtime@sha256:${"b".repeat(64)}`,
				storageClass: "agent-nas",
				placement: compute
					? { architecture: "amd64", legacyUnplaced, compute }
					: undefined,
			},
			`sha256:${"a".repeat(64)}`,
			{
				readSessionMaintenanceBinding: async () => ({ directoryId, receipt }),
				recordMaintenanceView,
			},
		);
	if (published)
		receipt = {
			claimUid: await views(original).reserve(scope.agentId),
			digest,
		};
	const bind = (compute: SnapshotCompute, policy?: LegacyPolicy) =>
		views(compute, policy).bind(scope, 1, project);
	return {
		client,
		seed,
		writes,
		loseNextDelete,
		scope,
		directoryId,
		digest,
		recordMaintenanceView,
		bind,
	};
}
function completedSnapshot(
	job: V1Job,
	original: SnapshotCompute,
	digest: string,
) {
	const name = job.metadata?.name;
	const uid = job?.metadata?.uid;
	const template = job?.spec?.template;
	const container = template?.spec?.containers[0];
	if (!name || !uid || !template?.spec || !container)
		throw new Error("Missing snapshot Job");
	const pod: V1Pod = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			namespace: job.metadata?.namespace,
			name: "snapshot",
			labels: {
				...template.metadata?.labels,
				"batch.kubernetes.io/controller-uid": uid,
			},
			ownerReferences: [
				{ apiVersion: "batch/v1", kind: "Job", name, uid, controller: true },
			],
			annotations: {
				...template.metadata?.annotations,
				...(original === "acs"
					? { "alibabacloud.com/instance-id": "acs-test123" }
					: original === "eci"
						? { "k8s.aliyun.com/eci-instance-id": "eci-test123" }
						: {}),
			},
		},
		spec: {
			...template.spec,
			nodeName: original ? "virtual-kubelet-zone" : "local-node",
		},
		status: {
			phase: "Succeeded",
			containerStatuses: [
				{
					name: container.name,
					ready: false,
					image: "fixture",
					imageID: "fixture",
					restartCount: 0,
					state: { terminated: { exitCode: 0, message: digest } },
				},
			],
		},
	};
	job.status = { conditions: [{ type: "Complete", status: "True" }] };
	return { job, uid, name, pod };
}
async function pendingSnapshot(original: SnapshotCompute, published = false) {
	const fixture = await snapshotFixture(original, published);
	expect(await fixture.bind(original)).toBe(false);
	const name = fixture.writes.find((object) => object.kind === "Job")?.metadata
		?.name;
	const job = name && (await fixture.client.read<V1Job>("Job", name));
	if (!job) throw new Error("Missing snapshot Job");
	return { ...fixture, ...completedSnapshot(job, original, fixture.digest) };
}

function useLegacySnapshot(job: V1Job, pod: V1Pod) {
	for (const meta of [job.metadata, job.spec?.template.metadata, pod.metadata])
		if (meta?.annotations) delete meta.annotations[placementKey];
	// Production Workers predating placement records named the receipt container "snapshot".
	for (const container of [
		job.spec?.template.spec?.containers[0],
		pod.spec?.containers[0],
		pod.status?.containerStatuses?.[0],
	]) {
		if (!container) throw new Error("Missing legacy snapshot container");
		container.name = "snapshot";
	}
}

describe.each([false, true])(
	"existing snapshot Job (published view %s)",
	(published) => {
		it.each([
			["eci", "acs", false],
			["acs", "eci", false],
			["eci", undefined, false],
			["acs", undefined, false],
			["eci", "acs", true],
			["eci", undefined, true],
			[undefined, "acs", false],
		] as const)(
			"records the original %s Job after the Worker switches to %s (legacy ECI %s)",
			async (original, current, legacy) => {
				const {
					job,
					pod,
					seed,
					bind,
					writes,
					recordMaintenanceView,
					scope,
					directoryId,
					digest,
				} = await pendingSnapshot(original, published);
				if (legacy) useLegacySnapshot(job, pod);
				seed(job);
				seed(pod);
				await expect(bind(current)).resolves.toBe(true);
				if (published) expect(recordMaintenanceView).not.toHaveBeenCalled();
				else
					expect(recordMaintenanceView).toHaveBeenCalledExactlyOnceWith(
						scope,
						directoryId,
						{ claimUid: expect.any(String), digest },
					);
				expect(writes.filter((object) => object.kind === "Job")).toHaveLength(
					1,
				);
			},
		);
	},
);

describe.each([false, true])(
	"repeat snapshot reconciliation (published view %s)",
	(published) => {
		describe.each(["controller", "template", "both"] as const)(
			"missing %s placement record",
			(missing) => {
				it.each([
					"delete acknowledged",
					"delete unknown",
					"create unknown",
				] as const)(
					"rejects a new ECI Job across Worker restarts (%s)",
					async (outcome) => {
						const {
							client,
							seed,
							writes,
							loseNextDelete,
							digest,
							bind,
							recordMaintenanceView,
						} = await snapshotFixture("eci", published);
						const create = client.create.bind(client);
						client.create = async (object) => {
							if (object.kind !== "Job") return create(object);
							const admitted = structuredClone(object);
							const sent = admitted as V1Job;
							if (missing !== "template" && sent.metadata?.annotations)
								delete sent.metadata.annotations[placementKey];
							if (
								missing !== "controller" &&
								sent.spec?.template.metadata?.annotations
							)
								delete sent.spec.template.metadata.annotations[placementKey];
							const stored = await create(admitted);
							const { job, pod, name } = completedSnapshot(
								structuredClone(stored) as V1Job,
								"eci",
								digest,
							);
							seed(job);
							seed(pod);
							if (outcome === "delete unknown") loseNextDelete("Job", name);
							if (outcome === "create unknown")
								throw new Error("create response lost");
							return stored;
						};
						await expect(bind("eci")).rejects.toThrow();
						await expect(bind("eci")).rejects.toThrow(
							"Invalid maintenance snapshot placement",
						);
						await expect(bind("acs")).rejects.toThrow(
							"Invalid maintenance snapshot placement",
						);
						expect(recordMaintenanceView).not.toHaveBeenCalled();
						if (outcome !== "delete acknowledged")
							expect(writes.filter((obj) => obj.kind === "Job")).toHaveLength(
								1,
							);
					},
				);
			},
		);

		it("retains a pending original unplaced Job through completion", async () => {
			const { job, pod, bind, seed, writes, recordMaintenanceView } =
				await pendingSnapshot(undefined, published);
			await expect(bind("acs", "retain-until-lifecycle")).resolves.toBe(false);
			seed(job);
			seed(pod);
			await expect(bind("acs", "retain-until-lifecycle")).resolves.toBe(true);
			expect(recordMaintenanceView).toHaveBeenCalledTimes(published ? 0 : 1);
			expect(writes.filter((object) => object.kind === "Job")).toHaveLength(1);
		});

		it("discards a late completion until Kubernetes removes the retired Job", async () => {
			const { client, name, digest, bind, seed, recordMaintenanceView } =
				await pendingSnapshot(undefined, published);
			await expect(bind("acs")).resolves.toBe(false);
			const original = await client.read<V1Job>("Job", name);
			if (!original) throw new Error("Missing original Job");
			const completed = completedSnapshot(original, undefined, digest);
			const terminal = await client.replace(completed.job);
			seed(completed.pod);
			await expect(bind("acs")).rejects.toThrow(
				"Maintenance resource ownership mismatch",
			);
			expect(recordMaintenanceView).not.toHaveBeenCalled();
			expect(await client.read("Job", name)).toEqual(terminal);
			await client.delete(terminal);
			await expect(bind("acs")).resolves.toBe(false);
			expect((await client.read("Job", name))?.metadata?.uid).not.toBe(
				terminal.metadata?.uid,
			);
		});

		it("keeps a retired UID unusable after losing its update response", async () => {
			const { client, name, digest, bind, seed, recordMaintenanceView } =
				await pendingSnapshot(undefined, published);
			const replace = client.replace.bind(client);
			vi.spyOn(client, "replace").mockImplementationOnce(async (object) => {
				await replace(object);
				throw new Error("retirement response lost");
			});
			await expect(bind("acs")).rejects.toThrow("retirement response lost");
			const retired = await client.read<V1Job>("Job", name);
			if (!retired) throw new Error("Missing retired Job");
			expect(retired.spec).toMatchObject({
				suspend: false,
				parallelism: 0,
				activeDeadlineSeconds: 1,
				ttlSecondsAfterFinished: 0,
			});
			const completed = completedSnapshot(retired, undefined, digest);
			const terminal = await replace(completed.job);
			seed(completed.pod);
			await expect(bind("eci", "retain-until-lifecycle")).rejects.toThrow(
				"Maintenance resource ownership mismatch",
			);
			expect(recordMaintenanceView).not.toHaveBeenCalled();
			expect(await client.read("Job", name)).toEqual(terminal);
		});

		it.each(["Complete", "Failed"] as const)(
			"preserves the original %s result when the Job finishes before retirement commits",
			async (condition) => {
				const { client, job, pod, bind, seed, recordMaintenanceView } =
					await pendingSnapshot(undefined, published);
				const replace = client.replace.bind(client);
				vi.spyOn(client, "replace").mockImplementationOnce(async (request) => {
					job.status = { conditions: [{ type: condition, status: "True" }] };
					await replace(job);
					if (condition === "Complete") seed(pod);
					return replace(request);
				});
				await expect(bind("acs")).rejects.toMatchObject({ code: "conflict" });
				if (condition === "Complete")
					await expect(bind("acs")).resolves.toBe(true);
				else
					await expect(bind("acs")).rejects.toThrow(
						"Maintenance view preparation failed",
					);
				expect(recordMaintenanceView).toHaveBeenCalledTimes(
					condition === "Complete" && !published ? 1 : 0,
				);
			},
		);

		it.each([
			["pending", "acs", "reject"],
			["suspended", "acs", "reject"],
			["suspended", "acs", "retain-until-lifecycle"],
			["suspended", undefined, undefined],
			["suspended", "eci", "reject"],
		] as const)(
			"retires the %s original Job before reconciling on %s (%s)",
			async (state, compute, policy) => {
				const {
					client,
					job,
					uid,
					name,
					pod,
					bind,
					seed,
					writes,
					digest,
					scope,
					directoryId,
					recordMaintenanceView,
				} = await pendingSnapshot(undefined, published);
				if (state === "suspended") {
					if (!job.spec) throw new Error("Missing snapshot Job");
					seed({ ...job, spec: { ...job.spec, suspend: true } } as V1Job);
					seed(pod);
				}
				await expect(bind(compute, policy)).resolves.toBe(false);
				const retired = await client.read<V1Job>("Job", name);
				if (!retired) throw new Error("Missing retired Job");
				expect(retired.metadata?.uid).toBe(uid);
				expect(retired.metadata?.labels?.["app.kubernetes.io/component"]).toBe(
					"agent-maintenance-view-retired",
				);
				expect(retired.spec).toMatchObject({
					suspend: false,
					parallelism: 0,
					activeDeadlineSeconds: 1,
					ttlSecondsAfterFinished: 0,
					template: job.spec?.template,
				});
				await expect(bind(compute, policy)).rejects.toThrow(
					"Maintenance resource ownership mismatch",
				);
				// The Job deadline and TTL controllers can finish and remove this UID without a Worker.
				await client.delete(
					await client.replace({
						...retired,
						status: {
							conditions: [
								{ type: "Failed", status: "True", reason: "DeadlineExceeded" },
							],
						},
					} as V1Job),
				);
				seed(pod);
				expect(recordMaintenanceView).not.toHaveBeenCalled();
				await expect(bind(compute, policy)).resolves.toBe(false);
				await expect(bind(compute, policy)).resolves.toBe(false);
				const replacement = await client.read<V1Job>("Job", name);
				if (!replacement) throw new Error("Missing replacement Job");
				expect(replacement.metadata?.uid).not.toBe(uid);
				const confirmed = completedSnapshot(replacement, compute, digest);
				seed(confirmed.job);
				await expect(bind(compute, policy)).rejects.toThrow(
					"Missing maintenance view digest",
				);
				seed(confirmed.pod);
				await expect(bind(compute, policy)).resolves.toBe(true);
				expect(
					writes.filter(
						(object) => object.kind === "Job" && object.metadata?.uid !== uid,
					),
				).toHaveLength(1);
				if (published) expect(recordMaintenanceView).not.toHaveBeenCalled();
				else
					expect(recordMaintenanceView).toHaveBeenCalledExactlyOnceWith(
						scope,
						directoryId,
						{ claimUid: expect.any(String), digest },
					);
			},
		);

		it("waits for a terminating UID and recovers an unknown same-name create", async () => {
			const {
				client,
				job,
				uid,
				name,
				pod,
				bind,
				seed,
				writes,
				recordMaintenanceView,
			} = await pendingSnapshot(undefined, published);
			seed({
				...job,
				metadata: { ...job.metadata, deletionTimestamp: new Date() },
			} as V1Job);
			seed(pod);
			await expect(bind("acs")).resolves.toBe(false);
			const terminating = await client.read<V1Job>("Job", name);
			if (!terminating) throw new Error("Missing terminating Job");
			expect(terminating.metadata?.uid).toBe(uid);
			expect(writes.filter((object) => object.kind === "Job")).toHaveLength(1);
			expect(recordMaintenanceView).not.toHaveBeenCalled();
			await client.delete(terminating);
			const create = client.create.bind(client);
			client.create = async (object) => {
				const result = await create(object);
				if (object.kind === "Job") throw new Error("create response lost");
				return result;
			};
			await expect(bind("acs")).rejects.toThrow("create response lost");
			await expect(bind("acs")).resolves.toBe(false);
			expect(writes.filter((object) => object.kind === "Job")).toHaveLength(2);
			expect(recordMaintenanceView).not.toHaveBeenCalled();
		});

		it("keeps stale retirement and cleanup requests from touching the replacement Job", async () => {
			const { client, name, uid, bind, writes, recordMaintenanceView } =
				await pendingSnapshot(undefined, published);
			await expect(bind("acs")).resolves.toBe(false);
			const retired = await client.read<V1Job>("Job", name);
			if (!retired) throw new Error("Missing retired Job");
			await client.delete(retired);
			await expect(bind("acs")).resolves.toBe(false);
			const replacement = await client.read("Job", name);
			expect(replacement?.metadata?.uid).toBeTruthy();
			expect(replacement?.metadata?.uid).not.toBe(uid);
			await expect(client.replace(retired)).rejects.toMatchObject({
				code: "conflict",
			});
			await expect(client.delete(retired)).rejects.toMatchObject({
				code: "conflict",
			});
			expect((await client.read("Job", name))?.metadata?.uid).toBe(
				replacement?.metadata?.uid,
			);
			expect(
				writes.filter(
					(object) => object.kind === "Job" && object.metadata?.uid !== uid,
				),
			).toHaveLength(1);
			expect(recordMaintenanceView).not.toHaveBeenCalled();
		});
	},
);

it("preserves the failure result of a terminal unplaced Job after a placement change", async () => {
	const { client, name, uid, job, seed, bind, recordMaintenanceView } =
		await pendingSnapshot(undefined);
	seed({
		...job,
		status: { conditions: [{ type: "Failed", status: "True" }] },
	} as V1Job);
	await expect(bind("acs")).rejects.toThrow(
		"Maintenance view preparation failed",
	);
	expect((await client.read("Job", name))?.metadata?.uid).toBe(uid);
	expect(recordMaintenanceView).not.toHaveBeenCalled();
});

it("keeps ordinary Kubernetes scheduling on a Job created without cloud placement", async () => {
	const { job, pod, bind, seed, recordMaintenanceView } =
		await pendingSnapshot(undefined);
	if (!job.spec?.template.spec || !pod.spec)
		throw new Error("Missing snapshot specs");
	for (const spec of [job.spec.template.spec, pod.spec]) {
		spec.nodeSelector = { nodepool: "local-workers" };
		spec.tolerations = [
			{
				key: "workload",
				operator: "Equal",
				value: "worker",
				effect: "NoSchedule",
			},
		];
	}
	seed(job);
	seed(pod);
	await expect(bind(undefined)).resolves.toBe(true);
	expect(recordMaintenanceView).toHaveBeenCalledOnce();
});

it("requires the original unscheduled template when retaining a pending unplaced Job", async () => {
	const { client, name, seed, bind, recordMaintenanceView } =
		await pendingSnapshot(undefined);
	const job = await client.read<V1Job>("Job", name);
	if (!job?.spec?.template.spec) throw new Error("Missing original Job");
	job.spec.template.spec.nodeSelector = { nodepool: "local-workers" };
	seed(job);
	await expect(bind("acs", "retain-until-lifecycle")).rejects.toThrow(
		"Invalid maintenance snapshot placement",
	);
	expect(recordMaintenanceView).not.toHaveBeenCalled();
});

it.each(["original template", "child spec", "container status"] as const)(
	"requires the new receipt container to match the original ACS Job (%s)",
	async (change) => {
		const { job, pod, bind, seed, recordMaintenanceView } =
			await pendingSnapshot("acs");
		const container =
			change === "original template"
				? job.spec?.template.spec?.containers[0]
				: change === "child spec"
					? pod.spec?.containers[0]
					: pod.status?.containerStatuses?.[0];
		if (!container) throw new Error("Missing receipt container");
		container.name = "snapshot-eci";
		seed(job);
		seed(pod);
		await expect(bind("acs")).rejects.toThrow();
		expect(recordMaintenanceView).not.toHaveBeenCalled();
	},
);

it.each([
	"wrong record",
	"missing template owner",
	"foreign Job owner",
	"unknown legacy shape",
	"missing Pod instance",
	"wrong Pod instance",
	"foreign Pod owner",
	"Pod in another namespace",
] as const)(
	"rejects an unconfirmed original ECI Job with placement disabled (%s)",
	async (change) => {
		const { job, pod, seed, bind, recordMaintenanceView } =
			await pendingSnapshot("eci");
		if (
			!job.metadata?.annotations ||
			!job.metadata.labels ||
			!job.spec?.template.metadata?.labels ||
			!job.spec.template.spec ||
			!pod.metadata?.labels
		)
			throw new Error("Missing fixture");
		const agent = "agent-infra.agora.io/agent";
		switch (change) {
			case "wrong record":
				job.metadata.annotations[
					"agent-infra.agora.io/agent-workload-placement"
				] = "acs:amd64";
				break;
			case "missing template owner":
				delete job.spec.template.metadata.labels[agent];
				break;
			case "foreign Job owner":
				job.metadata.labels[agent] = "another-agent";
				break;
			case "unknown legacy shape":
				useLegacySnapshot(job, pod);
				job.spec.template.spec.tolerations = [];
				break;
			case "missing Pod instance":
				useLegacySnapshot(job, pod);
				pod.metadata.annotations = {};
				break;
			case "wrong Pod instance":
				useLegacySnapshot(job, pod);
				pod.metadata.annotations = {
					"alibabacloud.com/instance-id": "acs-test123",
				};
				break;
			case "foreign Pod owner":
				useLegacySnapshot(job, pod);
				pod.metadata.labels[agent] = "another-agent";
				break;
			case "Pod in another namespace":
				pod.metadata.namespace = "helm-history";
				break;
		}
		seed(job);
		seed(pod);
		await expect(bind(undefined)).rejects.toThrow();
		expect(recordMaintenanceView).not.toHaveBeenCalled();
	},
);

it.each([
	["eci", "ACS", { "alibabacloud.com/instance-id": "acs-test123" }],
	["eci", "missing instance", {}],
	[
		"eci",
		"invalid ECI instance",
		{ "k8s.aliyun.com/eci-instance-id": "invalid" },
	],
	[
		"eci",
		"conflicting instances",
		{
			"k8s.aliyun.com/eci-instance-id": "eci-test123",
			"alibabacloud.com/instance-id": "acs-test123",
		},
	],
	["acs", "ECI", { "k8s.aliyun.com/eci-instance-id": "eci-test123" }],
	["acs", "missing instance", {}],
	[
		"acs",
		"invalid ACS instance",
		{ "alibabacloud.com/instance-id": "acs-INVALID" },
	],
	[
		"acs",
		"conflicting instances",
		{
			"alibabacloud.com/instance-id": "acs-test123",
			"k8s.aliyun.com/eci-instance-id": "eci-test123",
		},
	],
] as const)(
	"requires the configured %s compute on the Job Pod publishing a maintenance view (%s)",
	async (compute, _case, annotations) => {
		const {
			client,
			seed,
			scope,
			directoryId,
			digest,
			recordMaintenanceView,
			bind: bindUnder,
			name,
			job,
			uid,
			pod,
		} = await pendingSnapshot(compute);
		const bind = () => bindUnder(compute);
		const recordKey = "agent-infra.agora.io/agent-workload-placement";
		expect(job.metadata?.annotations?.[recordKey]).toBe(
			compute === "acs" ? "acs:amd64" : "amd64",
		);
		if (compute === "acs") {
			expect(job?.spec?.template.metadata).toMatchObject({
				labels: {
					"alibabacloud.com/acs": "true",
					"alibabacloud.com/compute-class": "general-purpose",
					"alibabacloud.com/compute-qos": "default",
				},
				annotations: {
					"network.alibabacloud.com/enable-network-policy-agent": "true",
				},
			});
			seed({ ...job, metadata: { ...job.metadata, annotations: {} } });
			await expect(bind()).rejects.toThrow(
				"Invalid maintenance snapshot placement",
			);
			const unmarked = structuredClone(job);
			if (!unmarked.spec?.template.metadata)
				throw new Error("Missing Job template");
			unmarked.spec.template.metadata.annotations = {};
			seed(unmarked);
			await expect(bind()).rejects.toThrow(
				"Invalid maintenance snapshot placement",
			);
		}
		const completed: V1Job = {
			...job,
			status: { conditions: [{ type: "Complete", status: "True" }] },
		};
		if (compute === "eci") useLegacySnapshot(completed, pod);
		seed(completed);
		pod.metadata = {
			...pod.metadata,
			annotations: {
				...job.spec?.template.metadata?.annotations,
				...annotations,
			},
		};
		seed(pod);
		await expect(bind()).rejects.toThrow(
			`Maintenance Pod compute does not match admitted ${compute.toUpperCase()} placement`,
		);
		expect(recordMaintenanceView).not.toHaveBeenCalled();
		await client.delete(pod);

		const confirmed = {
			...job?.spec?.template.metadata?.annotations,
			...(compute === "acs"
				? { "alibabacloud.com/instance-id": "acs-test123" }
				: { "k8s.aliyun.com/eci-instance-id": "eci-test123" }),
		};
		seed({
			...pod,
			metadata: {
				...pod.metadata,
				name: "foreign-snapshot",
				annotations: confirmed,
				ownerReferences: [
					{
						apiVersion: "batch/v1",
						kind: "Job",
						name,
						uid: "another-job",
						controller: true,
					},
				],
			},
		});
		await expect(bind()).rejects.toThrow("Missing maintenance view digest");
		expect(recordMaintenanceView).not.toHaveBeenCalled();
		seed(evictedSnapshot(pod));
		const retry = {
			...pod,
			metadata: {
				...pod.metadata,
				name: "snapshot-retry",
				annotations: confirmed,
			},
		};
		if (compute === "acs") {
			seed({
				...retry,
				metadata: {
					...retry.metadata,
					annotations: { "alibabacloud.com/instance-id": "acs-test123" },
				},
			});
			await expect(bind()).rejects.toThrow(
				"Invalid maintenance snapshot placement",
			);
			seed({
				...retry,
				metadata: {
					...retry.metadata,
					labels: { "batch.kubernetes.io/controller-uid": uid },
				},
			});
			await expect(bind()).rejects.toThrow(
				"Invalid maintenance snapshot placement",
			);
			expect(recordMaintenanceView).not.toHaveBeenCalled();
		}
		seed(retry);
		await expect(bind()).resolves.toBe(true);
		expect(recordMaintenanceView).toHaveBeenCalledExactlyOnceWith(
			scope,
			directoryId,
			{ claimUid: expect.any(String), digest },
		);
	},
);

it.each([
	["eci", "acs"],
	["acs", "eci"],
] as const)(
	"verifies each Job's actual compute when publishing Skill references across a %s to %s rollout",
	async (originalCompute, nextCompute) => {
		const fixture = await snapshotFixture(originalCompute, false, "opencode");
		const { bind, client, digest, recordMaintenanceView, scope, seed } =
			fixture;
		await expect(bind(originalCompute)).resolves.toBe(false);
		const original = await client.read<V1Job>(
			"Job",
			`maint-view-${scope.sandboxId}`,
		);
		if (!original) throw new Error("Missing original snapshot");
		const first = completedSnapshot(original, originalCompute, digest);
		seed(first.job);
		seed({
			...first.pod,
			metadata: { ...first.pod.metadata, name: "first-snapshot" },
		});

		await expect(bind(nextCompute)).resolves.toBe(false);
		const referenceName = fixture.writes.find((item) =>
			item.metadata?.name?.startsWith("maint-refs-"),
		)?.metadata?.name;
		const reference =
			referenceName && (await client.read<V1Job>("Job", referenceName));
		if (!reference) throw new Error("Missing reference snapshot");
		const template = reference.spec?.template.spec;
		expect(template?.containers[0]?.command?.slice(-2)).toEqual([
			digest,
			"--skill-references",
		]);
		expect(template?.volumes).toContainEqual({ name: "source", emptyDir: {} });
		expect(template?.containers[0]?.name).toBe(`snapshot-${nextCompute}`);

		const wrong = completedSnapshot(reference, originalCompute, digest);
		seed(wrong.job);
		seed(wrong.pod);
		await expect(bind(nextCompute)).rejects.toThrow(
			`Maintenance Pod compute does not match admitted ${nextCompute.toUpperCase()} placement`,
		);
		expect(recordMaintenanceView).not.toHaveBeenCalled();

		seed(completedSnapshot(reference, nextCompute, digest).pod);
		await expect(bind(nextCompute)).resolves.toBe(true);
		expect(recordMaintenanceView).toHaveBeenCalledExactlyOnceWith(
			scope,
			fixture.directoryId,
			{ claimUid: expect.any(String), digest },
		);
	},
);

it.each([
	[undefined, undefined],
	["claude", "--claude-native"],
	["codex", "--codex-native"],
	["opencode", "--opencode-native"],
	["pi", "--pi-native"],
] as const)(
	"checks the published view Job and its Pod on recovery (Native project %s)",
	checkPublishedView,
);

function evictedSnapshot(pod: V1Pod): V1Pod {
	return {
		...pod,
		metadata: {
			...pod.metadata,
			name: `${pod.metadata?.name}-evicted`,
			annotations: {},
		},
		status: {
			phase: "Failed",
			reason: "Evicted",
			containerStatuses: pod.status?.containerStatuses?.map((status) => ({
				...status,
				state: { terminated: { exitCode: 0, message: "d".repeat(64) } },
			})),
		},
	};
}

async function checkPublishedView(
	nativeProject: "claude" | "codex" | "opencode" | "pi" | undefined,
	projectFlag: string | undefined,
) {
	const namespace = "agents";
	const root = randomUUID();
	const sandboxId = randomUUID();
	const digest = "c".repeat(64);
	const scope = {
		agentId: "first-agent",
		sessionId: "first-session",
		sandboxId,
	};
	const objects = new Map<string, KubernetesObject>();
	const pods: V1Pod[] = [];
	let receipt: { claimUid: string; digest: string } | null = null;
	let changedPod = false;
	let pendingProjection: V1Job | undefined;
	let issued = 0;
	const client: WorkerKubernetesClientV1 = {
		namespace,
		async read<T extends KubernetesObject>(kind: string, name: string) {
			return (objects.get(`${kind}/${name}`) as T) ?? null;
		},
		async list<T extends KubernetesObject>(_kind: string, selector: string) {
			return pods.filter((p) =>
				selector.endsWith(p.metadata?.ownerReferences?.[0]?.uid ?? "invalid"),
			) as T[];
		},
		async create<T extends KubernetesObject>(obj: T) {
			const current = structuredClone(obj);
			const uid = randomUUID();
			current.metadata = { ...current.metadata, uid, resourceVersion: "1" };
			objects.set(`${current.kind}/${current.metadata.name}`, current);
			if (current.kind === "Job") {
				++issued;
				const job = current as V1Job;
				const references = current.metadata.name?.startsWith("maint-refs-");
				const expectedDigest = references || receipt ? digest : undefined;
				expect(job.spec?.template.spec?.containers[0]?.command).toEqual([
					"node",
					"/app/dist/maintenance-view.mjs",
					...(projectFlag ? [projectFlag] : []),
					sandboxId,
					...(expectedDigest ? [expectedDigest] : []),
					...(references ? ["--skill-references"] : []),
				]);
				if (references) {
					expect(nativeProject).toBeDefined();
					expect(job.spec?.template.spec?.volumes).toContainEqual({
						name: "source",
						emptyDir: {},
					});
				}
				if (references && !receipt) pendingProjection = job;
				else
					job.status = { conditions: [{ type: "Complete", status: "True" }] };
				const spec = structuredClone(job.spec?.template.spec);
				if (!spec?.containers[0]?.volumeMounts?.[0])
					throw new Error("Missing snapshot mounts");
				if (changedPod)
					spec.containers[0].volumeMounts[0].mountPath = "/unexpected";
				const succeeded: V1Pod = {
					metadata: {
						...job.spec?.template.metadata,
						namespace,
						name: `snapshot-${issued}`,
						ownerReferences: [
							{
								apiVersion: "batch/v1",
								kind: "Job",
								name: current.metadata.name ?? "",
								uid,
								controller: true,
							},
						],
					},
					spec,
					status: {
						phase: "Succeeded",
						containerStatuses: [
							{
								name: "snapshot",
								image: "fixture",
								imageID: "fixture",
								ready: false,
								restartCount: 0,
								state: { terminated: { exitCode: 0, message: digest } },
							},
						],
					},
				};
				pods.push(evictedSnapshot(succeeded), succeeded);
			}
			return current;
		},
		async replace<T extends KubernetesObject>(_o: T): Promise<T> {
			throw new Error("unexpected replace");
		},
		async delete(obj) {
			objects.delete(`${obj.kind}/${obj.metadata?.name}`);
		},
	};
	const views = createSessionMaintenanceViews(
		client,
		{
			namespace,
			storageClass: "agent-nas",
			image: `registry.test/runtime@sha256:${"b".repeat(64)}`,
		},
		`sha256:${"a".repeat(64)}`,
		{
			async readSessionMaintenanceBinding() {
				return { directoryId: root, receipt };
			},
			async recordMaintenanceView(_scope, _dir, binding) {
				receipt = binding;
			},
		},
	);
	const references = nativeProject !== undefined;
	const jobsPerFence = references ? 2 : 1;
	if (references) {
		await expect(views.bind(scope, 1, nativeProject)).resolves.toBe(false);
		await expect(views.bind(scope, 1, nativeProject)).resolves.toBe(false);
		expect(issued).toBe(2);
		expect(receipt).toBeNull();
		if (!pendingProjection) throw new Error("Missing reference projection Job");
		pendingProjection.status = {
			conditions: [{ type: "Complete", status: "True" }],
		};
	}
	expect(await views.bind(scope, 1, nativeProject)).toBe(true);
	expect(receipt).toMatchObject({ digest });
	expect(issued).toBe(jobsPerFence);
	expect(await views.bind(scope, 2, nativeProject)).toBe(true);
	expect(issued).toBe(jobsPerFence * 2);
	for (const key of objects.keys())
		if (key.startsWith("Job/")) objects.delete(key);
	expect(
		await views.isPublished(scope.agentId, { directoryId: root, receipt }),
	).toBe(true);
	expect(
		await views.isPublished(scope.agentId, {
			directoryId: root,
			receipt: null,
		}),
	).toBe(false);
	expect(issued).toBe(jobsPerFence * 2);
	changedPod = true;
	await expect(views.bind(scope, 3, nativeProject)).rejects.toThrow(
		"Invalid maintenance snapshot Pod",
	);
}
