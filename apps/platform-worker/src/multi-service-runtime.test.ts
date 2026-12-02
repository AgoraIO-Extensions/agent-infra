import {
	defaultMultiServiceResourceProfileV1,
	MultiServiceManifestDocumentV1Schema,
	MultiServiceResourceProfileAnnotationV1,
} from "@agent-infra/contracts/pilot";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import { WorkloadPreflightRejectedErrorV1 } from "@agent-infra/platform-core";
import type {
	KubernetesObject,
	V1ConfigMap,
	V1Deployment,
	V1Endpoints,
	V1Job,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
	V1PodSpec,
	V1ReplicaSet,
	V1StatefulSet,
} from "@kubernetes/client-node";
import { ObjectSerializer } from "@kubernetes/client-node/dist/gen/models/ObjectSerializer.js";
import { describe, expect, it } from "vitest";
import { workloadTestPolicy } from "./kubernetes.fixture.js";
import {
	type WorkerKubernetesClientV1,
	WorkloadKubernetesError,
} from "./kubernetes-client.js";
import { workloadResourceNameV1 } from "./kubernetes-runtime-comparison.js";
import {
	createMultiServiceRuntimeOperations,
	isMultiService,
	type MultiServiceRuntimePolicyV1,
	multiServiceWorkloadImageProjectionV1,
	resolveMultiServiceResourceConfigurationV1,
} from "./multi-service-runtime.js";
import { parentWorkloadImageProjectionV1 } from "./parent-workload-image-projection.js";
import { projectStandardParentDemandImagesV1 } from "./standard-parent-demand-images.js";
import { sessionSandboxTemplateBindingFixture } from "./test-support/session-sandbox-v4.js";
import {
	publicBasePathEnvironmentV1,
	workloadInteractionRouteV1,
} from "./workload-public-route.js";
import { projectWorkspaceSnapshotMaterializerV1 } from "./workspace-snapshot-materializer.js";

const manifest = MultiServiceManifestDocumentV1Schema.parse({
	schemaVersion: 1,
	entryServiceName: "web",
	resources: [
		{
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: { name: "web" },
			spec: {
				replicas: 1,
				selector: { matchLabels: { app: "web" } },
				template: {
					metadata: { labels: { app: "web" } },
					spec: {
						volumes: [{ name: "config", configMap: { name: "web-config" } }],
						containers: [
							{
								name: "web",
								image: `sha256:${"a".repeat(64)}`,
								ports: [{ name: "http", port: 8080, targetPort: 8080 }],
								volumeMounts: [
									{ name: "config", mountPath: "/etc/web", readOnly: true },
								],
							},
						],
					},
				},
			},
		},
		{
			apiVersion: "apps/v1",
			kind: "Deployment",
			metadata: { name: "worker" },
			spec: {
				replicas: 1,
				selector: { matchLabels: { app: "worker" } },
				template: {
					metadata: { labels: { app: "worker" } },
					spec: {
						containers: [{ name: "worker", image: `sha256:${"b".repeat(64)}` }],
					},
				},
			},
		},
		{
			apiVersion: "v1",
			kind: "Service",
			metadata: {
				name: "web",
				annotations: {
					"agent-infra.agora.io/entry": "true",
					[MultiServiceResourceProfileAnnotationV1]: "small",
				},
			},
			spec: {
				type: "ClusterIP",
				selector: { app: "web" },
				ports: [{ name: "http", port: 8080, targetPort: 8080 }],
			},
		},
		{
			apiVersion: "v1",
			kind: "Service",
			metadata: {
				name: "worker",
				annotations: { [MultiServiceResourceProfileAnnotationV1]: "small" },
			},
			spec: {
				type: "ClusterIP",
				selector: { app: "worker" },
				ports: [{ name: "http", port: 8080, targetPort: 8080 }],
			},
		},
		{
			apiVersion: "v1",
			kind: "ConfigMap",
			metadata: { name: "web-config" },
			spec: { data: { "app.conf": "hello=world\n" } },
		},
	],
});

const smallProfile = {
	profileId: "small",
	displayName: "Small",
	estimatedResources: { cpuMillicores: 100, memoryMiB: 128, storageGiB: 1 },
	resources: {
		requests: { cpu: "25m", memory: "32Mi" },
		limits: { cpu: "100m", memory: "128Mi" },
	},
} as const;

const migrationManifest = MultiServiceManifestDocumentV1Schema.parse({
	...manifest,
	resources: [
		...manifest.resources,
		{
			apiVersion: "batch/v1",
			kind: "Job",
			metadata: { name: "migrate" },
			spec: {
				backoffLimit: 1,
				activeDeadlineSeconds: 300,
				template: {
					metadata: { labels: { app: "migration" } },
					spec: {
						restartPolicy: "Never",
						containers: [
							{ name: "migrate", image: `sha256:${"d".repeat(64)}` },
						],
					},
				},
			},
		},
	],
});

const upgradedManifest = MultiServiceManifestDocumentV1Schema.parse({
	...manifest,
	resources: manifest.resources.map((resource) => {
		if (resource.kind === "ConfigMap")
			return {
				...resource,
				spec: { data: { "app.conf": "hello=upgraded\n" } },
			};
		if (resource.kind !== "Deployment" || resource.metadata.name !== "web")
			return resource;
		return {
			...resource,
			spec: {
				...resource.spec,
				template: {
					...resource.spec.template,
					spec: {
						...resource.spec.template.spec,
						containers: resource.spec.template.spec.containers.map(
							(container) => ({
								...container,
								image: `sha256:${"e".repeat(64)}`,
							}),
						),
					},
				},
			},
		};
	}),
});

const statefulManifest = (() => {
	const web = manifest.resources.find(
		(resource) =>
			resource.kind === "Deployment" && resource.metadata.name === "web",
	);
	if (web?.kind !== "Deployment") throw new Error("stateful fixture missing");
	return MultiServiceManifestDocumentV1Schema.parse({
		...manifest,
		resources: [
			{
				...web,
				kind: "StatefulSet",
				spec: { ...web.spec, serviceName: "web" },
			},
			...manifest.resources.filter((resource) => resource !== web),
			{
				apiVersion: "v1",
				kind: "PersistentVolumeClaim",
				metadata: { name: "web-data" },
				spec: {
					accessModes: ["ReadWriteOnce"],
					resources: { requests: { storage: "1Gi" } },
				},
			},
		],
	});
})();

function desired(multiService = manifest) {
	return validateAgentWorkloadDesiredV1({
		schemaVersion: 1,
		requestId: "request-a",
		traceId: "trace-a",
		agentId: "agent-a",
		configRevision: 1,
		workloadRevision: 1,
		fence: 1,
		expectedWorkload: { state: "absent" },
		namespaceRef: "agents",
		imageDigest: `sha256:${"c".repeat(64)}`,
		registryAdmission: {
			schemaVersion: 1,
			immutableDigest: `sha256:${"c".repeat(64)}`,
			runtimeManifest: {
				schemaVersion: 1,
				interactionMode: "self-managed",
				service: { port: 8080 },
				health: { path: "/" },
			},
			policyEvidence: {
				schemaVersion: 1,
				policyRef: "policy",
				decisionRef: "decision",
				subjectRef: "subject",
				agentId: "agent-a",
				imageDigest: `sha256:${"c".repeat(64)}`,
				evaluatedAt: "2026-01-01T00:00:00.000Z",
			},
			runtimeManifestParsingEvidence: {
				schemaVersion: 1,
				labelName: "io.agora.agent.runtime.manifest",
				utf8ByteLength: 1,
				maxDepth: 1,
				duplicateKeysDetected: false,
				unknownFieldsDetected: false,
			},
		},
		runtimeManifest: {
			schemaVersion: 1,
			interactionMode: "self-managed",
			service: { port: 8080 },
			health: { path: "/" },
		},
		resourceProfileRef: "profile",
		env: {},
		service: { name: "agent-a", port: 8080 },
		health: { path: "/", timeoutSeconds: 5, failureThreshold: 3 },
		persistentVolume: {
			name: "agent-a-data",
			mountPath: "/workspace",
			storageProfileRef: "storage",
			accessMode: "ReadWriteOnce",
			retention: "retain",
		},
		serviceAccount: { name: "agent-a", kubernetesApiAccess: false },
		networkPolicy: {
			deploymentPolicyRef: "network",
			ingressMode: "self-managed-route",
			kubernetesApiAccess: false,
			platformDatabaseAccess: false,
			connectionDatabaseAccess: false,
			decryptionKeyringAccess: false,
		},
		route: {
			name: "agent-a",
			exposure: "self-managed",
			tlsRequired: true,
			interactionOrigin: {
				schemaVersion: 1,
				origin: "https://agent-a.example.test",
			},
		},
		secretRefs: [],
		desiredState: "running",
		replicas: 1,
		multiService,
	});
}

function snapshotDesired(multiService = manifest) {
	return validateAgentWorkloadDesiredV1({
		...desired(multiService),
		workspaceSnapshots: [
			{
				snapshotId: "snapshot-a",
				name: "repo",
				digest: `sha256:${"b".repeat(64)}`,
				sizeBytes: 128,
				mountPath: "/opt/agent/workspaces/repo",
				objectRef: "object-a",
			},
		],
	});
}

function fakeClient(options: { bumpGeneration?: boolean } = {}) {
	const resources = new Map<string, KubernetesObject>();
	const client: WorkerKubernetesClientV1 = {
		namespace: "agents",
		async read(kind, name) {
			return (resources.get(`${kind}/${name}`) ?? null) as never;
		},
		async list(kind, selector) {
			const [key, expected] = selector.split("=", 2);
			return [...resources.values()].filter(
				(resource) =>
					resource.kind === kind &&
					(key === undefined || resource.metadata?.labels?.[key] === expected),
			) as never;
		},
		async create(object) {
			const stored = {
				...object,
				metadata: {
					...object.metadata,
					uid: `${object.kind}-${object.metadata?.name}`,
					resourceVersion: "1",
					generation: 1,
				},
			};
			resources.set(`${object.kind}/${object.metadata?.name}`, stored);
			return stored;
		},
		async replace(object) {
			const current = resources.get(`${object.kind}/${object.metadata?.name}`);
			const replaced = {
				...object,
				metadata: {
					...object.metadata,
					uid: object.metadata?.uid ?? current?.metadata?.uid,
					resourceVersion:
						object.metadata?.resourceVersion ??
						current?.metadata?.resourceVersion,
					generation:
						object.metadata?.generation ??
						(current?.metadata?.generation ?? 0) +
							(options.bumpGeneration && current ? 1 : 0),
				},
			};
			resources.set(`${object.kind}/${object.metadata?.name}`, replaced);
			return replaced;
		},
		async delete(object) {
			resources.delete(`${object.kind}/${object.metadata?.name}`);
		},
	};
	return { client, resources };
}

const basePolicy = {
	namespace: "agents",
	multiServiceResourceProfiles: [smallProfile],
	routeHostSuffix: "example.test",
	ingressClassName: "nginx",
	tlsSecretName: "tls",
	routeSelector: { "app.kubernetes.io/name": "ingress" },
	workspaceSnapshotEgress: [
		{
			destination: {
				namespace: "agent-infra-d-ac-1107",
				podLabels: { app: "d-snapshot-storage" },
			},
			port: 9000,
		},
	],
} satisfies MultiServiceRuntimePolicyV1;

it("rejects a complete standard projection when normal multi-service images omit the authenticated main", () => {
	const value = desired();
	const policy = {
		...workloadTestPolicy,
		...basePolicy,
		imageRepository: "registry.example.test/multi",
	};
	const binding = {
		...sessionSandboxTemplateBindingFixture(value.imageDigest),
		imageRepository: policy.imageRepository,
	};
	expect(() =>
		projectStandardParentDemandImagesV1(value, binding, { policy }),
	).toThrow("PARENT_DEMAND_MAIN_IMAGE_MISSING");
});

it("image-only projection reuses normal multi-service workloads and migration with no client calls", async () => {
	const policy = {
		...basePolicy,
		imageRepository: "registry.example.test/multi",
	};
	const fake = fakeClient();
	const value = desired();
	if (!isMultiService(value)) throw new Error("missing multi-service fixture");
	expect(() =>
		parentWorkloadImageProjectionV1({
			desired: value,
			sourceKind: "standard",
		}),
	).toThrow("WORKLOAD_IMAGE_BINDING_MISMATCH");
	const operations = createMultiServiceRuntimeOperations({
		client: fake.client,
		policy,
	});
	await operations.apply(value);
	const actual = [...fake.resources.values()].filter((resource) =>
		["Deployment", "StatefulSet"].includes(resource.kind ?? ""),
	);
	const projected = multiServiceWorkloadImageProjectionV1(value, policy);
	expect(projected.map((group) => group.resourceName).sort()).toEqual(
		actual.map((resource) => resource.metadata?.name).sort(),
	);
	expect(
		projected
			.flatMap((group) => group.images.map((image) => image.image))
			.sort(),
	).toEqual([
		`registry.example.test/multi@sha256:${"a".repeat(64)}`,
		`registry.example.test/multi@sha256:${"b".repeat(64)}`,
	]);
	const migrationValue = desired(migrationManifest);
	if (!isMultiService(migrationValue))
		throw new Error("missing multi-service fixture");
	const migration = multiServiceWorkloadImageProjectionV1(
		migrationValue,
		policy,
	);
	expect(
		migration.some(
			(group) =>
				group.resourceKind === "Job" &&
				group.images.some((image) =>
					image.image.endsWith(`sha256:${"d".repeat(64)}`),
				),
		),
	).toBe(true);
});

const snapshotStorageEgress = [
	{
		destination: {
			namespace: "agent-infra-d-ac-1107",
			podLabels: { app: "d-snapshot-storage" },
		},
		port: 9000,
	},
] as const;

function snapshotProjection() {
	return projectWorkspaceSnapshotMaterializerV1(
		[
			{
				snapshotId: "snapshot-a",
				name: "repo",
				digest: `sha256:${"a".repeat(64)}`,
				sizeBytes: 128,
				objectRef: "object-a",
				signedUrl: "https://objects.example.test/snapshot-a",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
		],
		{
			imageDigest: `registry.example.test/platform-worker@sha256:${"b".repeat(64)}`,
			allowedOrigins: ["https://objects.example.test"],
			cacheSizeLimit: "2Gi",
			credentialSecretName: "snapshot-credentials",
			resources: {
				requests: { cpu: "100m", memory: "128Mi" },
				limits: { cpu: "1", memory: "512Mi" },
			},
		},
	);
}

function snapshotPod(
	controller: V1Deployment | V1Job,
	projection: ReturnType<typeof snapshotProjection>,
): V1Pod {
	return {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			name: `${controller.metadata?.name}-pod`,
			namespace: "agents",
			uid: `pod-${controller.metadata?.uid}`,
			labels: controller.spec?.template.metadata?.labels,
			ownerReferences: [
				{
					apiVersion: controller.apiVersion ?? "",
					kind: controller.kind ?? "",
					name: controller.metadata?.name ?? "",
					uid: controller.metadata?.uid ?? "",
					controller: true,
				},
			],
		},
		spec: structuredClone(controller.spec?.template.spec),
		status: {
			initContainerStatuses: [
				{
					name: "workspace-snapshot-materializer",
					image: projection.initContainers[0]?.image ?? "",
					imageID: projection.initContainers[0]?.image ?? "",
					restartCount: 0,
					ready: true,
					state: {
						terminated: {
							exitCode: 0,
							startedAt: new Date("2026-11-07T00:00:00Z"),
							finishedAt: new Date("2026-11-07T00:00:02Z"),
						},
					},
				},
			],
		},
	};
}

/** 记录每一次 Kubernetes 调用（含读取与列举），用于证明拒绝发生在任何调用之前。 */
function recordingClient(client: WorkerKubernetesClientV1) {
	const calls: string[] = [];
	const recorded: WorkerKubernetesClientV1 = {
		namespace: client.namespace,
		read(kind, name) {
			calls.push(`read ${kind}/${name}`);
			return client.read(kind, name);
		},
		list(kind, selector) {
			calls.push(`list ${kind}`);
			return client.list(kind, selector);
		},
		create(object) {
			calls.push(`create ${object.kind}/${object.metadata?.name}`);
			return client.create(object);
		},
		replace(object) {
			calls.push(`replace ${object.kind}/${object.metadata?.name}`);
			return client.replace(object);
		},
		delete(object) {
			calls.push(`delete ${object.kind}/${object.metadata?.name}`);
			return client.delete(object);
		},
	};
	return { client: recorded, calls };
}

/** 带存储档位的 StatefulSet 档位；资源量与 small 不同，便于断言注入来源。 */
const databaseProfile = {
	profileId: "database",
	displayName: "Database",
	estimatedResources: { cpuMillicores: 200, memoryMiB: 256, storageGiB: 5 },
	resources: {
		requests: { cpu: "50m", memory: "64Mi" },
		limits: { cpu: "200m", memory: "256Mi" },
	},
	storageSize: "5Gi",
} as const;

/** StatefulSet 自身声明 database 档位，覆盖其 Service 上的 small。 */
const databaseManifest = MultiServiceManifestDocumentV1Schema.parse({
	...statefulManifest,
	resources: statefulManifest.resources.map((resource) =>
		resource.kind === "StatefulSet"
			? {
					...resource,
					metadata: {
						...resource.metadata,
						annotations: {
							[MultiServiceResourceProfileAnnotationV1]: "database",
						},
					},
				}
			: resource,
	),
});

const pvcKey = `PersistentVolumeClaim/${workloadResourceNameV1("agent-a")}-web-data`;

function storedPvc(fake: ReturnType<typeof fakeClient>) {
	return fake.resources.get(pvcKey) as V1PersistentVolumeClaim | undefined;
}

/** 把已创建的 Deployment/StatefulSet 标记为就绪，使 observe 继续检查 PVC。 */
function markWorkloadsReady(fake: ReturnType<typeof fakeClient>) {
	for (const resource of fake.resources.values())
		if (resource.kind === "Deployment" || resource.kind === "StatefulSet")
			(resource as V1Deployment | V1StatefulSet).status = {
				availableReplicas: 1,
				readyReplicas: 1,
				replicas: 1,
			};
}

describe("multi-service resource policy", () => {
	it.each([manifest, migrationManifest])(
		"rejects additive snapshot egress policies before workload writes and during observation %#",
		async (source) => {
			const value = snapshotDesired(source);
			if (!isMultiService(value)) throw new Error();
			const fake = fakeClient();
			const foreign = {
				kind: "NetworkPolicy",
				metadata: { name: "foreign" },
				spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] },
			};
			fake.resources.set("NetworkPolicy/foreign", foreign);
			const operations = createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: {
					...basePolicy,
					workspaceSnapshotProjection: snapshotProjection(),
				},
			});
			await expect(operations.apply(value)).rejects.toMatchObject({
				code: "policy",
			});
			expect(fake.resources.size).toBe(1);
			fake.resources.delete("NetworkPolicy/foreign");
			const identity = await operations.apply(value);
			fake.resources.set("NetworkPolicy/foreign", foreign);
			expect(await operations.observe(value, identity)).toBe("drifted");
		},
	);

	it("isolates migration egress and preserves same-Agent dependencies with and without snapshots", async () => {
		const value = snapshotDesired(migrationManifest);
		if (!isMultiService(value)) throw new Error();
		const without = fakeClient();
		await createMultiServiceRuntimeOperations({
			client: without.client,
			policy: basePolicy,
		}).apply(value);
		const withoutNetwork = [...without.resources.values()].find(
			(resource) => resource.kind === "NetworkPolicy",
		) as V1NetworkPolicy | undefined;
		expect(withoutNetwork?.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(withoutNetwork?.spec?.egress).toEqual([
			{
				to: [
					{
						podSelector: {
							matchLabels: {
								"agent-infra.agora.io/agent": workloadResourceNameV1(
									value.agentId,
								),
							},
						},
					},
				],
			},
		]);
		const withSnapshot = fakeClient();
		await createMultiServiceRuntimeOperations({
			client: withSnapshot.client,
			policy: {
				...basePolicy,
				workspaceSnapshotProjection: snapshotProjection(),
				workspaceSnapshotEgress: [
					{ destination: { ip: "203.0.113.10" }, port: 9000 },
				],
			},
		}).apply(value);
		const network = [...withSnapshot.resources.values()].find(
			(resource) => resource.kind === "NetworkPolicy",
		) as V1NetworkPolicy | undefined;
		expect(network?.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(network?.spec?.ingress).toEqual([]);
		expect(network?.spec?.egress).toEqual([
			{
				to: [{ ipBlock: { cidr: "203.0.113.10/32" } }],
				ports: [{ protocol: "TCP", port: 9000 }],
			},
			{
				to: [
					{
						podSelector: {
							matchLabels: {
								"agent-infra.agora.io/agent": workloadResourceNameV1(
									value.agentId,
								),
							},
						},
					},
				],
			},
		]);
	});

	it("adds snapshot egress only when the trusted projection exists and preserves same-Agent peer traffic", async () => {
		const workspaceSnapshotEgress = [
			{
				destination: {
					namespace: "agent-infra-d-ac-1107",
					podLabels: { app: "d-snapshot-storage" },
				},
				port: 9000,
			},
		] as const;
		const value = snapshotDesired(manifest);
		if (!isMultiService(value)) throw new Error();
		const without = fakeClient();
		const withoutOperations = createMultiServiceRuntimeOperations({
			client: without.client,
			policy: { ...basePolicy, workspaceSnapshotEgress },
		});
		await withoutOperations.apply(value);
		const workloadName = workloadResourceNameV1(value.agentId);
		const withoutNetwork = without.resources.get(
			`NetworkPolicy/${workloadName}-web-network`,
		) as V1NetworkPolicy | undefined;
		expect(withoutNetwork?.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(withoutNetwork?.spec?.egress).toEqual([
			{
				to: [
					{
						podSelector: {
							matchLabels: {
								"agent-infra.agora.io/agent": workloadResourceNameV1(
									value.agentId,
								),
							},
						},
					},
				],
			},
		]);
		const noBinding = fakeClient();
		const noBindingValue = desired();
		if (!isMultiService(noBindingValue)) throw new Error();
		await createMultiServiceRuntimeOperations({
			client: noBinding.client,
			policy: {
				...basePolicy,
				workspaceSnapshotProjection: snapshotProjection(),
				workspaceSnapshotEgress,
			},
		}).apply(noBindingValue);
		const noBindingNetwork = noBinding.resources.get(
			`NetworkPolicy/${workloadName}-web-network`,
		) as V1NetworkPolicy | undefined;
		expect(noBindingNetwork?.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(noBindingNetwork?.spec?.egress).toEqual([
			{
				to: [
					{
						podSelector: {
							matchLabels: {
								"agent-infra.agora.io/agent": workloadResourceNameV1(
									value.agentId,
								),
							},
						},
					},
				],
			},
		]);

		const withSnapshot = fakeClient();
		const withOperations = createMultiServiceRuntimeOperations({
			client: withSnapshot.client,
			policy: {
				...basePolicy,
				workspaceSnapshotProjection: snapshotProjection(),
				workspaceSnapshotEgress,
				modelEgress: [{ destination: { ip: "203.0.113.8" }, port: 443 }],
				connectionEgress: [{ destination: { ip: "203.0.113.9" }, port: 443 }],
			},
		});
		await withOperations.apply(value);
		const withNetwork = withSnapshot.resources.get(
			`NetworkPolicy/${workloadName}-web-network`,
		) as V1NetworkPolicy | undefined;
		expect(withNetwork?.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(withNetwork?.spec?.egress).toEqual([
			{
				to: [{ ipBlock: { cidr: "203.0.113.8/32" } }],
				ports: [{ protocol: "TCP", port: 443 }],
			},
			{
				to: [{ ipBlock: { cidr: "203.0.113.9/32" } }],
				ports: [{ protocol: "TCP", port: 443 }],
			},
			{
				to: [
					{
						namespaceSelector: {
							matchLabels: {
								"kubernetes.io/metadata.name": "agent-infra-d-ac-1107",
							},
						},
						podSelector: { matchLabels: { app: "d-snapshot-storage" } },
					},
				],
				ports: [{ protocol: "TCP", port: 9000 }],
			},
			{
				to: [
					{
						podSelector: {
							matchLabels: {
								"agent-infra.agora.io/agent": workloadName,
							},
						},
					},
				],
			},
		]);
	});

	it("observes live snapshot Pods through ReplicaSet ownership while old Pods terminate", async () => {
		const fake = fakeClient();
		const projection = snapshotProjection();
		const observations: unknown[] = [];
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...basePolicy,
				workspaceSnapshotProjection: projection,
				workspaceSnapshotEgress: snapshotStorageEgress,
			},
			onWorkspaceSnapshot: (observation) => observations.push(observation),
		});
		const value = snapshotDesired(manifest);
		if (!isMultiService(value)) throw new Error();
		const identity = await operations.apply(value);
		if (!identity || identity === "pending") throw new Error();
		const expectedNetwork = [...fake.resources.values()].find(
			(resource) =>
				resource.kind === "NetworkPolicy" &&
				resource.metadata?.name?.endsWith("-web-network"),
		) as V1NetworkPolicy | undefined;
		if (!expectedNetwork?.spec)
			throw new Error("network policy fixture missing");
		expectedNetwork.spec = {
			...expectedNetwork.spec,
			egress: [{}],
		};
		expect(await operations.observe(value, identity)).toBe("drifted");
		await operations.apply(value);
		markWorkloadsReady(fake);
		expect(await operations.observe(value, identity)).toBe("pending");
		for (const resource of [...fake.resources.values()]) {
			if (resource.kind !== "Deployment") continue;
			const controller = resource as V1Deployment;
			const replicaSet: V1ReplicaSet = {
				apiVersion: "apps/v1",
				kind: "ReplicaSet",
				metadata: {
					name: `${controller.metadata?.name}-rs`,
					namespace: "agents",
					uid: `rs-${controller.metadata?.uid}`,
					ownerReferences: [
						{
							apiVersion: "apps/v1",
							kind: "Deployment",
							name: controller.metadata?.name ?? "",
							uid: controller.metadata?.uid ?? "",
							controller: true,
						},
					],
				},
			};
			const pod = snapshotPod(controller, projection);
			if (!pod.metadata) throw new Error();
			pod.metadata.ownerReferences = [
				{
					apiVersion: "apps/v1",
					kind: "ReplicaSet",
					name: replicaSet.metadata?.name ?? "",
					uid: replicaSet.metadata?.uid ?? "",
					controller: true,
				},
			];
			fake.resources.set(`ReplicaSet/${replicaSet.metadata?.name}`, replicaSet);
			fake.resources.set(`Pod/${pod.metadata?.name}`, pod);
		}
		expect(await operations.observe(value, identity)).toBe("healthy");
		expect(observations.length).toBeGreaterThan(0);
		expect(observations[0]).toMatchObject({
			outcome: "completed",
			durationMs: 2000,
			attempt: 1,
		});
		const pod = [...fake.resources.values()].find(
			(resource) => resource.kind === "Pod",
		) as V1Pod;
		if (!pod.metadata?.name) throw new Error();
		const terminating = structuredClone(pod);
		terminating.metadata = {
			...terminating.metadata,
			name: `${pod.metadata.name}-old`,
			uid: "terminating-old-pod",
			deletionTimestamp: new Date(),
		};
		const oldInit = terminating.status?.initContainerStatuses?.[0];
		if (!oldInit) throw new Error();
		oldInit.state = { terminated: { exitCode: 1 } };
		fake.resources.set(`Pod/${terminating.metadata.name}`, terminating);
		expect(await operations.observe(value, identity)).toBe("healthy");
		fake.resources.delete(`Pod/${pod.metadata.name}`);
		expect(await operations.observe(value, identity)).toBe("pending");
		fake.resources.set(`Pod/${pod.metadata.name}`, pod);
		fake.resources.delete(`Pod/${terminating.metadata.name}`);
		const init = pod.status?.initContainerStatuses?.[0];
		if (!init) throw new Error();
		init.state = {
			terminated: { exitCode: 1, message: "private snapshot content" },
		};
		expect(await operations.observe(value, identity)).toBe("unhealthy");
		expect(JSON.stringify(observations)).not.toContain(
			"private snapshot content",
		);
		const replicaSet = [...fake.resources.values()].find(
			(resource) => resource.kind === "ReplicaSet",
		) as V1ReplicaSet;
		if (!replicaSet.metadata?.ownerReferences?.[0]) throw new Error();
		replicaSet.metadata.ownerReferences[0].uid = "foreign-deployment";
		expect(await operations.observe(value, identity)).toBe("drifted");
	});

	it("rejects a migration whose snapshot init failed before launching application workloads", async () => {
		const fake = fakeClient();
		const projection = snapshotProjection();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...basePolicy,
				workspaceSnapshotProjection: projection,
				workspaceSnapshotEgress: snapshotStorageEgress,
			},
		});
		const value = snapshotDesired(migrationManifest);
		if (!isMultiService(value)) throw new Error();
		expect(await operations.apply(value)).toBe("pending");
		const job = [...fake.resources.values()].find(
			(resource) => resource.kind === "Job",
		) as V1Job;
		const pod = snapshotPod(job, projection);
		const init = pod.status?.initContainerStatuses?.[0];
		if (!init) throw new Error();
		init.state = { terminated: { exitCode: 1 } };
		fake.resources.set(`Pod/${pod.metadata?.name}`, pod);
		await expect(operations.apply(value)).rejects.toThrow(
			WorkloadPreflightRejectedErrorV1,
		);
		expect(
			[...fake.resources.values()].some(
				(resource) => resource.kind === "Deployment",
			),
		).toBe(false);
	});

	it("injects the platform snapshot projection into every workload and migration Pod", async () => {
		const fake = fakeClient();
		const projection = projectWorkspaceSnapshotMaterializerV1(
			[
				{
					snapshotId: "snapshot-a",
					name: "repo",
					digest: `sha256:${"a".repeat(64)}`,
					sizeBytes: 128,
					objectRef: "object-a",
					signedUrl: "https://objects.example.test/snapshot-a",
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
			],
			{
				imageDigest: `registry.example.test/platform-worker@sha256:${"b".repeat(64)}`,
				allowedOrigins: ["https://objects.example.test"],
				cacheSizeLimit: "2Gi",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
				credentialSecretName: "snapshot-credentials",
			},
		);
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...basePolicy,
				workspaceSnapshotProjection: projection,
				workspaceSnapshotEgress: snapshotStorageEgress,
			},
		});
		const value = snapshotDesired(migrationManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		for (const resource of fake.resources.values()) {
			if (
				resource.kind !== "Deployment" &&
				resource.kind !== "StatefulSet" &&
				resource.kind !== "Job"
			)
				continue;
			const spec = (resource as V1Deployment | V1StatefulSet | V1Job).spec
				?.template?.spec;
			if (!spec) throw new Error("missing PodTemplate");
			expect(spec.initContainers?.map(({ name }) => name)).toContain(
				"workspace-snapshot-materializer",
			);
			expect(spec.volumes?.map(({ name }) => name)).toContain(
				"workspace-snapshots",
			);
			expect(
				spec.containers.every((container) =>
					container.volumeMounts?.some(
						(mount) =>
							mount.mountPath === "/opt/agent/workspaces/repo" &&
							mount.readOnly === true,
					),
				),
			).toBe(true);
		}
	});
	it("injects saved Owner environment into every multi-service consumer", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, storageSize: "1Gi" },
		});
		const configuration = MultiServiceManifestDocumentV1Schema.parse({
			...statefulManifest,
			resources: [
				...statefulManifest.resources,
				...migrationManifest.resources.filter((r) => r.kind === "Job"),
			].map((r) => {
				if (
					r.kind !== "Deployment" &&
					r.kind !== "StatefulSet" &&
					r.kind !== "Job"
				)
					return r;
				return {
					...r,
					spec: {
						...r.spec,
						template: {
							...r.spec.template,
							spec: {
								...r.spec.template.spec,
								containers: r.spec.template.spec.containers.map((c) => ({
									...c,
									env: [
										{ name: "LOG_LEVEL", value: "warn" },
										{ name: "MANIFEST_ONLY", value: "kept" },
									],
								})),
							},
						},
					},
				};
			}),
		});
		const value = validateAgentWorkloadDesiredV1({
			...desired(configuration),
			env: { LOG_LEVEL: "info", OWNER_ONLY: "saved" },
		});
		if (!isMultiService(value)) throw new Error("invalid fixture");
		await operations.apply(value);
		const job = [...fake.resources.values()].find(
			(r) => r.kind === "Job",
		) as V1Job;
		job.status = { succeeded: 1 };
		await operations.apply(value);
		const consumers = [...fake.resources.values()].filter((r) =>
			["Deployment", "StatefulSet", "Job"].includes(r.kind ?? ""),
		);
		expect(consumers.map((r) => r.kind).sort()).toEqual([
			"Deployment",
			"Job",
			"StatefulSet",
		]);
		for (const resource of consumers) {
			const pod = (resource as V1Deployment | V1StatefulSet | V1Job).spec
				?.template.spec;
			for (const container of pod?.containers ?? []) {
				expect(container.env).toEqual(
					expect.arrayContaining([
						{ name: "LOG_LEVEL", value: "info" },
						{ name: "OWNER_ONLY", value: "saved" },
						{ name: "MANIFEST_ONLY", value: "kept" },
					]),
				);
				expect(
					container.env?.filter((e) => e.name === "LOG_LEVEL"),
				).toHaveLength(1);
			}
		}
		await operations.apply({ ...value, env: { LOG_LEVEL: "debug" } });
		for (const resource of fake.resources.values()) {
			if (resource.kind !== "Deployment" && resource.kind !== "StatefulSet")
				continue;
			for (const container of (resource as V1Deployment | V1StatefulSet).spec
				?.template.spec?.containers ?? []) {
				expect(container.env).toEqual(
					expect.arrayContaining([
						{ name: "LOG_LEVEL", value: "debug" },
						{ name: "MANIFEST_ONLY", value: "kept" },
					]),
				);
				expect(container.env?.some((e) => e.name === "OWNER_ONLY")).toBe(false);
			}
		}
	});
	it("normalizes SDK envFrom objects but detects Secret reference drift", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			policy: basePolicy,
			client: {
				...fake.client,
				async read(kind, name) {
					const resource = await fake.client.read(kind, name);
					return resource
						? ObjectSerializer.deserialize(
								JSON.parse(JSON.stringify(resource)),
								`V1${kind}`,
								"",
							)
						: null;
				},
			},
		});
		const value = validateAgentWorkloadDesiredV1({
			...desired(),
			secretRefs: [
				{
					schemaVersion: 1,
					ownerType: "agent-owner",
					ownerId: "owner-a",
					agentId: "agent-a",
					secretId: "secret-a",
					secretVersion: 1,
					configRevision: 1,
					algorithmVersion: "aes-256-gcm:v1",
					wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
					wrappingKeyVersion: "key-a",
					name: "owner-secret",
				},
			],
		});
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await operations.apply(value);
		markWorkloadsReady(fake);
		expect(await operations.observe(value, identity)).toBe("healthy");
		for (const resource of fake.resources.values()) {
			if (resource.kind !== "Deployment") continue;
			const container = (resource as V1Deployment).spec?.template.spec
				?.containers[0];
			if (!container) throw new Error("missing container");
			const original = container.envFrom;
			for (const changed of [
				[],
				[{ secretRef: { name: "foreign-secret", optional: false } }],
				[{ secretRef: { name: "owner-secret", optional: true } }],
				[
					{
						secretRef: { name: "owner-secret", optional: false },
						prefix: "OTHER_",
					},
				],
				[{ configMapRef: { name: "owner-secret", optional: false } }],
			]) {
				container.envFrom = changed;
				expect(await operations.observe(value, identity)).toBe("drifted");
			}
			container.envFrom = original;
		}
		expect(await operations.observe(value, identity)).toBe("healthy");
	});

	it.each([undefined, "registry-pull"])(
		"uses deployment pull policy %s for SDK-deserialized workloads and migration",
		async (imagePullSecretName) => {
			const fake = fakeClient();
			const policy = {
				...basePolicy,
				storageSize: "1Gi",
				imageRepository: "registry.example.test/custom",
				imagePullSecretName,
			};
			const client: WorkerKubernetesClientV1 = {
				...fake.client,
				async read(kind, name) {
					const resource = await fake.client.read(kind, name);
					const type = `V1${kind}`;
					return resource
						? ObjectSerializer.deserialize(
								ObjectSerializer.serialize(resource, type, ""),
								type,
								"",
							)
						: null;
				},
			};
			const operations = createMultiServiceRuntimeOperations({
				client,
				policy,
			});
			const value = desired(
				MultiServiceManifestDocumentV1Schema.parse({
					...statefulManifest,
					resources: [
						...statefulManifest.resources,
						...migrationManifest.resources.filter((r) => r.kind === "Job"),
					],
				}),
			);
			if (!isMultiService(value))
				throw new Error("multi-service fixture invalid");
			await operations.apply(value);
			const job = [...fake.resources.values()].find(
				(r) => r.kind === "Job",
			) as V1Job;
			job.status = { succeeded: 1 };
			const identity = await operations.apply(value);
			markWorkloadsReady(fake);
			expect(await operations.observe(value, identity)).toBe("healthy");
			for (const kind of ["Deployment", "StatefulSet", "Job"]) {
				const resource = [...fake.resources.values()].find(
					(r) => r.kind === kind,
				) as V1Deployment | V1StatefulSet | V1Job;
				const spec = (resource as V1Deployment | V1StatefulSet | V1Job).spec
					?.template?.spec;
				if (!spec) throw new Error("workload fixture missing");
				const expected = imagePullSecretName
					? [{ name: imagePullSecretName }]
					: [];
				expect(spec.imagePullSecrets ?? []).toEqual(expected);
				for (const container of spec.containers)
					expect(container.image).toMatch(
						/^registry\.example\.test\/custom@sha256:[a-f0-9]{64}$/,
					);
				expect(JSON.stringify([spec.containers, spec.volumes])).not.toContain(
					"registry-pull",
				);
				for (const changed of [
					[],
					[{ name: "foreign-pull" }],
					[{ name: "registry-pull" }, { name: "registry-pull" }],
				]) {
					if (JSON.stringify(changed) === JSON.stringify(expected)) continue;
					spec.imagePullSecrets = changed;
					expect(await operations.observe(value, identity)).toBe("drifted");
					if (kind === "Job")
						await expect(operations.apply(value)).rejects.toThrow(
							"pull policy drifted",
						);
				}
				spec.imagePullSecrets = expected;
			}
			expect(
				JSON.stringify(
					[...fake.resources.values()].filter(
						(r) => r.kind === "ServiceAccount" || r.kind === "Secret",
					),
				),
			).not.toContain("registry-pull");
		},
	);

	it.each(["", "other/secret", "UPPER", "x".repeat(254)])(
		"rejects invalid deployment pull secret %s before Kubernetes calls",
		(imagePullSecretName) => {
			const recorded = recordingClient(fakeClient().client);
			expect(() =>
				createMultiServiceRuntimeOperations({
					client: recorded.client,
					policy: { ...basePolicy, imagePullSecretName },
				}),
			).toThrow();
			expect(recorded.calls).toEqual([]);
		},
	);

	it("resolves the deployment profiles behind the contract default", () => {
		expect(
			resolveMultiServiceResourceConfigurationV1(basePolicy),
		).toMatchObject({
			profiles: [defaultMultiServiceResourceProfileV1, smallProfile],
			source: "deployment",
		});
	});

	it.each([false, true])(
		"converges repeated apply with API defaults=%s",
		async (defaults) => {
			const fake = fakeClient();
			const recorded = recordingClient(fake.client);
			const operations = createMultiServiceRuntimeOperations({
				client: recorded.client,
				policy: basePolicy,
			});
			const value = desired();
			if (!isMultiService(value))
				throw new Error("multi-service fixture invalid");
			await operations.apply(value);
			const name = `${workloadResourceNameV1("agent-a")}-web`;
			let current = fake.resources.get(`Deployment/${name}`) as V1Deployment;
			if (defaults) {
				const spec = current.spec;
				if (!spec) throw new Error("missing workload spec");
				spec.progressDeadlineSeconds = 600;
				spec.revisionHistoryLimit = 10;
				spec.strategy = {
					type: "RollingUpdate",
					rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" },
				};
				const pod = spec.template.spec;
				if (!pod) throw new Error("missing pod spec");
				Object.assign(pod, {
					dnsPolicy: "ClusterFirst",
					restartPolicy: "Always",
					schedulerName: "default-scheduler",
					serviceAccount: pod.serviceAccountName,
					terminationGracePeriodSeconds: 30,
				});
				for (const container of pod.containers) {
					Object.assign(container, {
						imagePullPolicy: "IfNotPresent",
						terminationMessagePath: "/dev/termination-log",
						terminationMessagePolicy: "File",
					});
					delete container.envFrom;
					for (const port of container.ports ?? []) port.protocol = "TCP";
				}
			}
			current = ObjectSerializer.deserialize(
				JSON.parse(JSON.stringify(current)),
				"V1Deployment",
				"",
			);
			fake.resources.set(`Deployment/${name}`, current);
			recorded.calls.length = 0;
			await operations.apply(value);
			expect(recorded.calls).not.toContain(`replace Deployment/${name}`);
			// A conflicting alias is real identity drift, not API defaulting.
			if (defaults) {
				if (!current.spec?.template.spec) throw new Error("missing pod spec");
				current.spec.template.spec.serviceAccount = "unexpected-account";
				recorded.calls.length = 0;
				await operations.apply(value);
				expect(recorded.calls).toContain(`replace Deployment/${name}`);
				current = fake.resources.get(`Deployment/${name}`) as V1Deployment;
			}
			// Drift in an owned field must still be repaired.
			if (!current.spec) throw new Error("missing workload spec");
			current.spec.replicas = 0;
			recorded.calls.length = 0;
			await operations.apply(value);
			expect(recorded.calls).toContain(`replace Deployment/${name}`);
		},
	);

	it("does not self-trigger the entry snapshot generation", async () => {
		const fake = fakeClient({ bumpGeneration: true });
		const recorded = recordingClient(fake.client);
		const operations = createMultiServiceRuntimeOperations({
			client: recorded.client,
			policy: basePolicy,
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		recorded.calls.length = 0;
		await operations.apply(value);
		expect(recorded.calls).not.toContain(
			`replace Deployment/${workloadResourceNameV1("agent-a")}-web`,
		);
	});

	it("returns the updated entry identity after binding a Secret fence", async () => {
		const fake = fakeClient();
		const replace = fake.client.replace.bind(fake.client);
		const client: WorkerKubernetesClientV1 = {
			...fake.client,
			async replace(object) {
				const updated = await replace(object);
				if (
					updated.kind === "Deployment" &&
					updated.metadata?.name?.endsWith("-web")
				) {
					updated.metadata.generation = (updated.metadata.generation ?? 0) + 1;
				}
				return updated;
			},
		};
		const operations = createMultiServiceRuntimeOperations({
			client,
			policy: basePolicy,
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		value.secretRefs.push({
			schemaVersion: 1,
			ownerType: "agent-owner",
			ownerId: "owner-a",
			agentId: "agent-a",
			secretId: "owner-secret",
			secretVersion: 1,
			configRevision: 1,
			algorithmVersion: "aes-256-gcm:v1",
			wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
			wrappingKeyVersion: "key-a",
			name: "owner-secret",
		});
		const secretUid = await operations.materializeSecret(
			value,
			"owner-secret",
			"API_KEY",
			new Uint8Array([1]),
		);
		const identity = await operations.apply(value);
		if (identity === "pending")
			throw new Error("multi-service apply did not return identity");
		const entryResource = fake.resources.get(
			`Deployment/${workloadResourceNameV1("agent-a")}-web`,
		) as V1Deployment;
		if (!entryResource.metadata) throw new Error("entry metadata missing");
		entryResource.metadata.generation = identity.generation;
		const updated = await operations.bindSecretFence(
			value,
			identity,
			"owner-secret",
			7,
			secretUid,
		);
		expect(updated.uid).toBe(identity.uid);
		const liveEntry = fake.resources.get(
			`Deployment/${workloadResourceNameV1("agent-a")}-web`,
		) as V1Deployment;
		expect(updated.generation).toBe(liveEntry.metadata?.generation);
		expect(updated.generation).toBeGreaterThanOrEqual(identity.generation);
		for (const resource of [...fake.resources.values()]) {
			if (resource.kind !== "Deployment") continue;
			const workload = resource as V1Deployment;
			fake.resources.set(`Pod/${resource.metadata?.name}`, {
				apiVersion: "v1",
				kind: "Pod",
				metadata: {
					name: resource.metadata?.name,
					labels: workload.spec?.template.metadata?.labels,
				},
				spec: workload.spec?.template.spec,
				status: { phase: "Running", containerStatuses: [{ ready: true }] },
			} as KubernetesObject);
		}
		expect(
			await operations.observeSecretFence(value, updated, "owner-secret", 7),
		).toBe(true);
	});

	it("cleans multi-service consumers before removing a materialized Secret", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: basePolicy,
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const ref = {
			schemaVersion: 1 as const,
			ownerType: "agent-owner" as const,
			ownerId: "owner-a",
			agentId: "agent-a",
			secretId: "owner-secret",
			secretVersion: 1,
			configRevision: 1,
			algorithmVersion: "aes-256-gcm:v1" as const,
			wrappingAlgorithmVersion: "rsa-oaep-sha256:v1" as const,
			wrappingKeyVersion: "key-a",
			name: "owner-secret",
		};
		value.secretRefs.push(ref);
		const identity = await operations.apply(value);
		if (identity === "pending") throw new Error("workload is pending");
		const secretUid = await operations.materializeSecret(
			value,
			ref.name,
			"API_KEY",
			new Uint8Array([1, 2, 3]),
		);
		const bound = await operations.bindSecretFence(
			value,
			identity,
			ref.name,
			7,
			secretUid,
		);
		const fence = {
			workloadUid: bound.uid,
			workloadGeneration: bound.generation,
			fence: 7,
		};
		expect(
			await operations.removeImmutableSecret(value, ref, fence, secretUid),
		).toBe(false);
		expect(
			await operations.cleanupAgent(value, false, {
				allowOwnershipTransition: true,
			}),
		).toBe(true);
		expect(await operations.removeImmutableSecret(value, ref, fence)).toBe(
			false,
		);
		expect(
			await operations.removeImmutableSecret(value, ref, fence, "stale-uid"),
		).toBe(false);
		const secret = await fake.client.read("Secret", ref.name);
		if (!secret?.metadata) throw new Error("missing Secret metadata");
		const annotations = secret.metadata.annotations;
		for (const [key, changed] of [
			["agent-infra.agora.io/agent-id", "foreign-agent"],
			["agent-infra.agora.io/fence", String(value.fence + 1)],
		] as const) {
			secret.metadata.annotations = { ...annotations, [key]: changed };
			expect(
				await operations.removeImmutableSecret(value, ref, fence, secretUid),
			).toBe(false);
		}
		secret.metadata.annotations = annotations;
		expect(
			await operations.removeImmutableSecret(value, ref, fence, secretUid),
		).toBe(true);
		expect(await fake.client.read("Secret", ref.name)).toBeNull();
	});

	it("re-reads and retries a Deployment update after a Kubernetes conflict", async () => {
		const fake = fakeClient();
		let conflictInjected = false;
		const replace = fake.client.replace.bind(fake.client);
		const conflicted: WorkerKubernetesClientV1 = {
			...fake.client,
			async replace(object) {
				if (object.kind === "Deployment" && !conflictInjected) {
					conflictInjected = true;
					throw new WorkloadKubernetesError("conflict", {
						status: 409,
						kind: "Deployment",
						verb: "update",
					});
				}
				return replace(object);
			},
		};
		const operations = createMultiServiceRuntimeOperations({
			client: conflicted,
			policy: basePolicy,
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		const key = `Deployment/${workloadResourceNameV1("agent-a")}-web`;
		const live = fake.resources.get(key) as V1Deployment;
		fake.resources.set(key, {
			...live,
			spec: { ...live.spec, replicas: 2 },
		} as V1Deployment);
		await operations.apply(value);
		expect(conflictInjected).toBe(true);
	});

	it.each([
		[
			"duplicate profile IDs",
			{ multiServiceResourceProfiles: [smallProfile, smallProfile] },
		],
		[
			"the reserved default profile ID",
			{
				multiServiceResourceProfiles: [
					{ ...smallProfile, profileId: "default" },
				],
			},
		],
		[
			"a schema-invalid profile",
			{
				multiServiceResourceProfiles: [
					{
						...smallProfile,
						resources: {
							requests: { cpu: "1Gi", memory: "1m" },
							limits: { cpu: "1Gi", memory: "1m" },
						},
					},
				],
			},
		],
		[
			"a schema-invalid cap",
			{
				multiServiceResourceCap: {
					cpuMillicores: 0,
					memoryMiB: 1,
					storageGiB: 1,
				},
			},
		],
	])("fails Worker assembly on %s", (_label, overrides) => {
		const fake = recordingClient(fakeClient().client);
		expect(() =>
			createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: {
					...basePolicy,
					...overrides,
				} as unknown as MultiServiceRuntimePolicyV1,
			}),
		).toThrow("multi-service resource policy invalid");
		expect(fake.calls).toEqual([]);
	});

	it.each([false, true])(
		"rejects a conflicting hostname Certificate before pruning stale multi-service resources (race=%s)",
		async (race) => {
			const fake = fakeClient();
			const recorded = recordingClient(fake.client);
			const legacy = createMultiServiceRuntimeOperations({
				client: recorded.client,
				policy: basePolicy,
			});
			const previous = desired();
			if (!isMultiService(previous))
				throw new Error("multi-service fixture invalid");
			await legacy.apply(previous);
			const web = [...fake.resources.values()].find(
				(resource) =>
					resource.kind === "Deployment" &&
					resource.metadata?.name?.endsWith("-web"),
			);
			if (!web) throw new Error("missing deployed web fixture");
			const staleName = `${workloadResourceNameV1("agent-a")}-legacy`;
			fake.resources.set(`Deployment/${staleName}`, {
				...web,
				metadata: { ...web.metadata, name: staleName },
			});
			const certificateName = `${workloadResourceNameV1("agent-a")}-tls`;
			const foreignCertificate = {
				apiVersion: "cert-manager.io/v1",
				kind: "Certificate",
				metadata: {
					namespace: "agents",
					name: certificateName,
					uid: "foreign-certificate",
					resourceVersion: "1",
				},
				spec: { secretName: "foreign" },
			} as KubernetesObject;
			if (!race)
				fake.resources.set(
					`Certificate/${certificateName}`,
					foreignCertificate,
				);
			let certificateReads = 0;
			const selectedClient: WorkerKubernetesClientV1 = {
				...recorded.client,
				async read(kind, name) {
					if (race && kind === "Certificate" && ++certificateReads === 2)
						fake.resources.set(
							`Certificate/${certificateName}`,
							foreignCertificate,
						);
					return recorded.client.read(kind, name);
				},
				async readMetadata(_kind, name) {
					const object = fake.resources.get(`Secret/${name}`);
					return object ? { metadata: object.metadata } : null;
				},
			};
			const selected = {
				...basePolicy,
				hostnameRoutes: {
					hostSuffix: "agents.example.test",
					platformOrigin: "https://platform.example.test",
					clusterIssuerName: "letsencrypt-http01-staging",
					agentIds: ["agent-a"],
				},
			};
			const candidate = validateAgentWorkloadDesiredV1({
				...previous,
				route: {
					...previous.route,
					...workloadInteractionRouteV1(selected, "agent-a"),
				},
			});
			if (!isMultiService(candidate))
				throw new Error("multi-service candidate invalid");
			const operations = createMultiServiceRuntimeOperations({
				client: selectedClient,
				policy: selected,
			});
			const before = structuredClone([...fake.resources.entries()]);
			recorded.calls.length = 0;
			await expect(
				operations.apply(candidate, { allowOwnershipTransition: true }),
			).rejects.toBeInstanceOf(WorkloadPreflightRejectedErrorV1);
			expect(
				recorded.calls.filter((call) => /^(create|replace|delete) /.test(call)),
			).toEqual([]);
			expect(
				[...fake.resources.entries()].filter(
					([key]) => !key.startsWith("Certificate/"),
				),
			).toEqual(before.filter(([key]) => !key.startsWith("Certificate/")));
			expect(fake.resources.get(`Certificate/${certificateName}`)).toEqual(
				foreignCertificate,
			);
			// Positive control: these owned resources really are eligible for pruning.
			await legacy.apply(previous, { allowOwnershipTransition: true });
			expect(recorded.calls).toContain(`delete Deployment/${staleName}`);
		},
	);
	it("rejects an over-cap Agent before any Kubernetes call, including stale-resource pruning", async () => {
		const fake = fakeClient();
		// small 档位每个工作负载 100m：两个服务 200m 在上限内，加迁移 Job 共 300m 超限。
		const cap = { cpuMillicores: 250, memoryMiB: 4_096, storageGiB: 20 };
		const recorded = recordingClient(fake.client);
		const operations = createMultiServiceRuntimeOperations({
			client: recorded.client,
			policy: { ...basePolicy, multiServiceResourceCap: cap },
		});
		const twoServices = desired();
		const withMigration = desired(migrationManifest);
		if (!isMultiService(twoServices) || !isMultiService(withMigration))
			throw new Error("multi-service fixture invalid");
		await operations.apply(twoServices);
		// 注入一个属于该 Agent、但不在期望清单中的旧 Deployment，作为 prune 的目标。
		const web = [...fake.resources.values()].find(
			(resource) =>
				resource.kind === "Deployment" &&
				resource.metadata?.name?.endsWith("-web"),
		);
		if (!web) throw new Error("Deployment fixture missing");
		const staleName = `${workloadResourceNameV1("agent-a")}-legacy`;
		fake.resources.set(`Deployment/${staleName}`, {
			...web,
			metadata: { ...web.metadata, name: staleName },
		});
		const before = structuredClone([...fake.resources.entries()]);
		recorded.calls.length = 0;

		await expect(
			operations.apply(withMigration, { allowOwnershipTransition: true }),
		).rejects.toThrow("MULTI_SERVICE_RESOURCE_CAP_EXCEEDED");
		expect(recorded.calls).toEqual([]);
		expect([...fake.resources.entries()]).toEqual(before);

		// 对照：未超限时同一所有权交接会清理旧资源，证明上面的 prune 是被上限拦下的。
		await operations.apply(twoServices, { allowOwnershipTransition: true });
		expect(recorded.calls).toContain(`delete Deployment/${staleName}`);
		expect(fake.resources.has(`Deployment/${staleName}`)).toBe(false);
	});

	it("sizes the PVC from the StatefulSet profile and injects that profile", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...basePolicy,
				multiServiceResourceProfiles: [smallProfile, databaseProfile],
				storageSize: "1Gi",
			},
		});
		const value = desired(databaseManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await operations.apply(value);
		expect(storedPvc(fake)?.spec?.resources?.requests?.storage).toBe("5Gi");
		const statefulSet = fake.resources.get(
			`StatefulSet/${workloadResourceNameV1("agent-a")}-web`,
		) as V1StatefulSet | undefined;
		expect(statefulSet?.spec?.template.spec?.containers[0]?.resources).toEqual(
			databaseProfile.resources,
		);
		markWorkloadsReady(fake);
		expect(await operations.observe(value, identity)).toBe("healthy");
	});

	it("sizes each PVC from the profile of the StatefulSet that owns it (#2523)", async () => {
		// web 使用 database 档位（5Gi），worker 改为第二个 StatefulSet 且档位无 storageSize。
		const worker = databaseManifest.resources.find(
			(resource) =>
				resource.kind === "Deployment" && resource.metadata.name === "worker",
		);
		if (worker?.kind !== "Deployment")
			throw new Error("worker fixture missing");
		const twoStateful = MultiServiceManifestDocumentV1Schema.parse({
			...databaseManifest,
			resources: [
				...databaseManifest.resources.filter((resource) => resource !== worker),
				{
					...worker,
					kind: "StatefulSet",
					spec: { ...worker.spec, serviceName: "worker" },
				},
				{
					apiVersion: "v1",
					kind: "PersistentVolumeClaim",
					metadata: { name: "worker-data" },
					spec: {
						accessModes: ["ReadWriteOnce"],
						resources: { requests: { storage: "9Gi" } },
					},
				},
			],
		});
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...basePolicy,
				multiServiceResourceProfiles: [smallProfile, databaseProfile],
				storageSize: "2Gi",
			},
		});
		const value = desired(twoStateful);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await operations.apply(value);
		const prefix = workloadResourceNameV1("agent-a");
		const storage = (name: string) =>
			(
				fake.resources.get(`PersistentVolumeClaim/${prefix}-${name}`) as
					| V1PersistentVolumeClaim
					| undefined
			)?.spec?.resources?.requests?.storage;
		expect(storage("web-data")).toBe("5Gi");
		expect(storage("worker-data")).toBe("2Gi");
		markWorkloadsReady(fake);
		expect(await operations.observe(value, identity)).toBe("healthy");
	});

	it("falls back to the deployment storage size when the StatefulSet profile has none", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, storageSize: "2Gi" },
		});
		const value = desired(statefulManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		// 用户清单中的 PVC 请求 1Gi，平台以部署策略为准。
		expect(storedPvc(fake)?.spec?.resources?.requests?.storage).toBe("2Gi");
	});

	it("fails closed when neither the profile nor the deployment sets a storage size", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: basePolicy,
		});
		const value = desired(statefulManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await expect(operations.apply(value)).rejects.toThrow(
			"multi-service storage policy missing",
		);
		expect(storedPvc(fake)).toBeUndefined();
	});

	it("treats an existing PVC whose size differs from the expected size as drift", async () => {
		const fake = fakeClient();
		const fallback = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, storageSize: "1Gi" },
		});
		const value = desired(statefulManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await fallback.apply(value);
		markWorkloadsReady(fake);
		expect(await fallback.observe(value, identity)).toBe("healthy");

		// 集群中的 PVC 被改成与策略不同的大小。
		const pvc = storedPvc(fake);
		if (!pvc?.spec?.resources) throw new Error("PVC fixture missing");
		fake.resources.set(pvcKey, {
			...pvc,
			spec: {
				...pvc.spec,
				resources: { requests: { storage: "3Gi" } },
			},
		} as V1PersistentVolumeClaim);
		await expect(fallback.apply(value)).rejects.toThrow(
			"multi-service PVC drifted",
		);
		expect(await fallback.observe(value, identity)).toBe("unhealthy");

		// 部署改为由 StatefulSet 档位声明 5Gi 后，按旧策略创建的 1Gi PVC 同样视为漂移。
		const profiledFake = fakeClient();
		const { storageSize: _storageSize, ...databaseWithoutStorage } =
			databaseProfile;
		const before = createMultiServiceRuntimeOperations({
			client: profiledFake.client,
			policy: {
				...basePolicy,
				multiServiceResourceProfiles: [smallProfile, databaseWithoutStorage],
				storageSize: "1Gi",
			},
		});
		const databaseValue = desired(databaseManifest);
		if (!isMultiService(databaseValue))
			throw new Error("multi-service fixture invalid");
		const databaseIdentity = await before.apply(databaseValue);
		markWorkloadsReady(profiledFake);
		expect(storedPvc(profiledFake)?.spec?.resources?.requests?.storage).toBe(
			"1Gi",
		);
		const after = createMultiServiceRuntimeOperations({
			client: profiledFake.client,
			policy: {
				...basePolicy,
				multiServiceResourceProfiles: [smallProfile, databaseProfile],
				storageSize: "1Gi",
			},
		});
		expect(await after.observe(databaseValue, databaseIdentity)).toBe(
			"unhealthy",
		);
		await expect(after.apply(databaseValue)).rejects.toThrow(
			"multi-service PVC drifted",
		);
		expect(storedPvc(profiledFake)?.spec?.resources?.requests?.storage).toBe(
			"1Gi",
		);
	});
});

describe("multi-service runtime operations", () => {
	it.each([
		["Deployment", manifest],
		["StatefulSet", statefulManifest],
		["Job", migrationManifest],
	] as const)(
		"applies the restricted Pod security baseline to every %s container",
		async (kind, source) => {
			const fake = fakeClient();
			const operations = createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: { ...basePolicy, storageSize: "1Gi" },
			});
			const value = desired(source);
			if (!isMultiService(value))
				throw new Error("multi-service fixture invalid");
			await operations.apply(value);
			const workloads = [...fake.resources.values()].filter(
				(resource) => resource.kind === kind,
			) as (V1Deployment | V1StatefulSet | V1Job)[];
			expect(workloads.length).toBeGreaterThan(0);
			for (const workload of workloads) {
				const pod = workload.spec?.template.spec;
				expect(pod?.automountServiceAccountToken).toBe(false);
				expect(pod?.securityContext).toMatchObject({
					runAsNonRoot: true,
					runAsUser: 1000,
					runAsGroup: 1000,
					fsGroup: 1000,
					seccompProfile: { type: "RuntimeDefault" },
				});
				for (const container of pod?.containers ?? []) {
					expect(container.securityContext).toMatchObject({
						runAsNonRoot: true,
						runAsUser: 1000,
						runAsGroup: 1000,
						allowPrivilegeEscalation: false,
						readOnlyRootFilesystem: true,
						capabilities: { drop: ["ALL"] },
						seccompProfile: { type: "RuntimeDefault" },
					});
				}
			}
		},
	);
	it("injects ownership, service accounts, network isolation and entry route", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				namespace: "agents",
				multiServiceResourceProfiles: [smallProfile],
				routeHostSuffix: "example.test",
				ingressClassName: "nginx",
				tlsSecretName: "tls",
				routeSelector: { "app.kubernetes.io/name": "ingress" },
			},
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		const deployment = [...fake.resources.values()].find(
			(resource) => resource.kind === "Deployment",
		) as V1Deployment | undefined;
		expect(deployment?.metadata?.labels?.["agent-infra.agora.io/agent"]).toBe(
			workloadResourceNameV1("agent-a"),
		);
		expect(
			(
				deployment as {
					spec?: {
						template?: { spec?: { containers?: [{ resources?: unknown }] } };
					};
				}
			).spec?.template?.spec?.containers?.[0]?.resources,
		).toEqual({
			requests: { cpu: "25m", memory: "32Mi" },
			limits: { cpu: "100m", memory: "128Mi" },
		});
		const configMap = [...fake.resources.values()].find(
			(resource) => resource.kind === "ConfigMap",
		) as V1ConfigMap | undefined;
		expect(configMap?.immutable).toBe(true);
		expect(configMap?.data).toEqual({ "app.conf": "hello=world\n" });
		expect(deployment?.spec?.template.spec?.volumes).toEqual([
			{
				name: "config",
				configMap: {
					name: `${workloadResourceNameV1("agent-a")}-web-config`,
					optional: false,
				},
			},
		]);
		expect(
			deployment?.spec?.template.spec?.containers[0]?.volumeMounts,
		).toEqual([{ name: "config", mountPath: "/etc/web", readOnly: true }]);
		expect(
			fake.resources.has(`ServiceAccount/${workloadResourceNameV1("agent-a")}`),
		).toBe(true);
		const network = [...fake.resources.values()].find(
			(resource) => resource.kind === "NetworkPolicy",
		);
		expect(
			network?.metadata?.annotations?.["agent-infra.agora.io/spec-hash"],
		).toBeTypeOf("string");
		expect(
			(network as V1NetworkPolicy | undefined)?.spec?.ingress?.[0]?._from,
		).toContainEqual({
			podSelector: {
				matchLabels: { "app.kubernetes.io/name": "ingress" },
			},
		});
		await operations.promote(value);
		expect(
			fake.resources.has(`Ingress/${workloadResourceNameV1("agent-a")}`),
		).toBe(true);
	});

	it("scopes the entry NetworkPolicy to a cross-namespace route controller", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, routeNamespace: "service-route-fixture" },
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		const network = [...fake.resources.values()].find(
			(resource) =>
				resource.kind === "NetworkPolicy" &&
				resource.metadata?.name?.endsWith("-web-network"),
		) as V1NetworkPolicy | undefined;
		const routePeer = network?.spec?.ingress?.[0]?._from?.find(
			(peer) => peer.namespaceSelector !== undefined,
		);
		expect(routePeer).toEqual({
			namespaceSelector: {
				matchLabels: { "kubernetes.io/metadata.name": "service-route-fixture" },
			},
			podSelector: {
				matchLabels: { "app.kubernetes.io/name": "ingress" },
			},
		});
	});

	it("fails closed when an immutable ConfigMap is changed in place", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				namespace: "agents",
				multiServiceResourceProfiles: [smallProfile],
				routeHostSuffix: "example.test",
				ingressClassName: "nginx",
				tlsSecretName: "tls",
				routeSelector: { "app.kubernetes.io/name": "ingress" },
			},
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		const configMap = fake.resources.get(
			`ConfigMap/${workloadResourceNameV1("agent-a")}-web-config`,
		) as V1ConfigMap | undefined;
		if (!configMap) throw new Error("ConfigMap fixture missing");
		fake.resources.set(
			`ConfigMap/${workloadResourceNameV1("agent-a")}-web-config`,
			{
				...configMap,
				data: { "app.conf": "tampered=true\n" },
			} as V1ConfigMap,
		);
		await expect(operations.apply(value)).rejects.toThrow(
			"ConfigMap is immutable and drifted",
		);
	});

	it("hands resources across manifest revisions and rolls back without losing state", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				namespace: "agents",
				multiServiceResourceProfiles: [smallProfile],
				routeHostSuffix: "example.test",
				ingressClassName: "nginx",
				tlsSecretName: "tls",
				routeSelector: { "app.kubernetes.io/name": "ingress" },
			},
		});
		const original = desired();
		const upgraded = desired(upgradedManifest);
		if (!isMultiService(original) || !isMultiService(upgraded))
			throw new Error("multi-service fixture invalid");
		await operations.apply(original);
		await operations.apply(upgraded, { allowOwnershipTransition: true });
		const upgradedDeployment = [...fake.resources.values()].find(
			(resource) =>
				resource.kind === "Deployment" &&
				resource.metadata?.name?.endsWith("-web"),
		) as V1Deployment | undefined;
		expect(upgradedDeployment?.spec?.template.spec?.containers[0]?.image).toBe(
			`sha256:${"e".repeat(64)}`,
		);
		expect(
			(
				fake.resources.get(
					`ConfigMap/${workloadResourceNameV1("agent-a")}-web-config`,
				) as V1ConfigMap
			)?.data,
		).toEqual({ "app.conf": "hello=upgraded\n" });
		await operations.apply(original, { allowOwnershipTransition: true });
		const rolledBackDeployment = [...fake.resources.values()].find(
			(resource) =>
				resource.kind === "Deployment" &&
				resource.metadata?.name?.endsWith("-web"),
		) as V1Deployment | undefined;
		expect(
			rolledBackDeployment?.spec?.template.spec?.containers[0]?.image,
		).toBe(`sha256:${"a".repeat(64)}`);
		expect(
			(
				fake.resources.get(
					`ConfigMap/${workloadResourceNameV1("agent-a")}-web-config`,
				) as V1ConfigMap
			)?.data,
		).toEqual({ "app.conf": "hello=world\n" });
	});

	it("keeps a StatefulSet PVC bound across an upgrade and rollback", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				namespace: "agents",
				multiServiceResourceProfiles: [smallProfile],
				storageSize: "1Gi",
				routeHostSuffix: "example.test",
				ingressClassName: "nginx",
				tlsSecretName: "tls",
				routeSelector: { "app.kubernetes.io/name": "ingress" },
			},
		});
		const original = desired(statefulManifest);
		const upgradedStatefulManifest = MultiServiceManifestDocumentV1Schema.parse(
			{
				...statefulManifest,
				resources: statefulManifest.resources.map((resource) =>
					resource.kind === "StatefulSet"
						? {
								...resource,
								spec: {
									...resource.spec,
									template: {
										...resource.spec.template,
										spec: {
											...resource.spec.template.spec,
											containers: resource.spec.template.spec.containers.map(
												(container) => ({
													...container,
													image: `sha256:${"e".repeat(64)}`,
												}),
											),
										},
									},
								},
							}
						: resource,
				),
			},
		);
		const upgraded = desired(upgradedStatefulManifest);
		if (!isMultiService(original) || !isMultiService(upgraded))
			throw new Error("multi-service fixture invalid");
		await operations.apply(original);
		const pvcName = `${workloadResourceNameV1("agent-a")}-web-data`;
		const before = fake.resources.get(`PersistentVolumeClaim/${pvcName}`) as
			| V1PersistentVolumeClaim
			| undefined;
		if (!before) throw new Error("PVC fixture missing");
		await operations.apply(upgraded, { allowOwnershipTransition: true });
		const afterUpgrade = fake.resources.get(
			`PersistentVolumeClaim/${pvcName}`,
		) as V1PersistentVolumeClaim | undefined;
		expect(afterUpgrade?.metadata?.uid).toBe(before.metadata?.uid);
		await operations.apply(original, { allowOwnershipTransition: true });
		const afterRollback = fake.resources.get(
			`PersistentVolumeClaim/${pvcName}`,
		) as V1PersistentVolumeClaim | undefined;
		expect(afterRollback?.metadata?.uid).toBe(before.metadata?.uid);
	});

	it("mounts every StatefulSet on the PVC that apply created for it", async () => {
		const web = manifest.resources.find(
			(resource) =>
				resource.kind === "Deployment" && resource.metadata.name === "web",
		);
		const worker = manifest.resources.find(
			(resource) =>
				resource.kind === "Deployment" && resource.metadata.name === "worker",
		);
		if (web?.kind !== "Deployment" || worker?.kind !== "Deployment")
			throw new Error("stateful fixture missing");
		const pvc = (name: string) => ({
			apiVersion: "v1",
			kind: "PersistentVolumeClaim",
			metadata: { name: `${name}-data` },
			spec: {
				accessModes: ["ReadWriteOnce"],
				resources: { requests: { storage: "1Gi" } },
			},
		});
		const longName = "inventory-database-primary";
		const twoStateful = MultiServiceManifestDocumentV1Schema.parse({
			...manifest,
			resources: [
				{
					...web,
					kind: "StatefulSet",
					spec: { ...web.spec, serviceName: "web" },
				},
				{
					...worker,
					kind: "StatefulSet",
					metadata: { ...worker.metadata, name: longName },
					spec: { ...worker.spec, serviceName: "worker" },
				},
				...manifest.resources.filter(
					(resource) => resource !== web && resource !== worker,
				),
				pvc("web"),
				pvc(longName),
			],
		});
		for (const [source, count] of [
			[statefulManifest, 1],
			[twoStateful, 2],
		] as const) {
			const fake = fakeClient();
			const operations = createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: { ...basePolicy, storageSize: "1Gi" },
			});
			const value = desired(source);
			if (!isMultiService(value))
				throw new Error("multi-service fixture invalid");
			await operations.apply(value);
			const statefulSets = [...fake.resources.values()].filter(
				(resource) => resource.kind === "StatefulSet",
			) as V1StatefulSet[];
			expect(statefulSets).toHaveLength(count);
			for (const set of statefulSets) {
				const claims = (set.spec?.template.spec?.volumes ?? []).flatMap(
					(volume) =>
						volume.persistentVolumeClaim
							? [volume.persistentVolumeClaim.claimName]
							: [],
				);
				expect(claims).toHaveLength(1);
				expect(fake.resources.has(`PersistentVolumeClaim/${claims[0]}`)).toBe(
					true,
				);
				expect(claims[0]?.length).toBeLessThanOrEqual(63);
			}
		}
	});

	it("reports pending while a workload has no available replica", async () => {
		const policy = {
			namespace: "agents",
			multiServiceResourceProfiles: [smallProfile],
			routeHostSuffix: "example.test",
			ingressClassName: "nginx",
			tlsSecretName: "tls",
			routeSelector: { "app.kubernetes.io/name": "ingress" },
		};
		for (const source of [manifest, statefulManifest]) {
			const fake = fakeClient();
			const operations = createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: { ...policy, storageSize: "1Gi" },
			});
			const value = desired(source);
			if (!isMultiService(value))
				throw new Error("multi-service fixture invalid");
			const identity = await operations.apply(value);
			expect(await operations.observe(value, identity)).toBe("pending");
			markWorkloadsReady(fake);
			expect(await operations.observe(value, identity)).toBe("healthy");
			const workload = [...fake.resources.values()].find(
				(resource) =>
					resource.kind === "Deployment" || resource.kind === "StatefulSet",
			) as V1Deployment | V1StatefulSet | undefined;
			if (!workload) throw new Error("workload fixture missing");
			workload.status = { availableReplicas: 0, readyReplicas: 0, replicas: 1 };
			expect(await operations.observe(value, identity)).toBe("pending");
		}
	});

	it("emits bounded diagnostics for readiness and endpoint failures", async () => {
		const fake = fakeClient();
		const diagnostics: unknown[] = [];
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, storageSize: "1Gi" },
			onHealthDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await operations.apply(value);
		await operations.observe(value, identity);
		expect(diagnostics[0]).toMatchObject({
			schemaVersion: 1,
			agentId: "agent-a",
			stage: "workload_not_ready",
		});
		expect(
			(
				diagnostics[0] as { workloads: { kind: string; name: string }[] }
			).workloads.some(
				(entry) => entry.kind === "Deployment" && entry.name.endsWith("-web"),
			),
		).toBe(true);
		markWorkloadsReady(fake);
		fake.resources.set(`Endpoints/${workloadResourceNameV1("agent-a")}-web`, {
			apiVersion: "v1",
			kind: "Endpoints",
			metadata: { name: `${workloadResourceNameV1("agent-a")}-web` },
			subsets: [{ addresses: [] }],
		} as V1Endpoints);
		diagnostics.length = 0;
		expect(await operations.observe(value, identity)).toBe("healthy");
		expect(diagnostics[0]).toMatchObject({ stage: "service_no_endpoints" });
		expect(
			(
				diagnostics[0] as {
					services: { name: string; endpointAddresses: number }[];
				}
			).services.some(
				(entry) => entry.name.endsWith("-web") && entry.endpointAddresses === 0,
			),
		).toBe(true);
	});

	it("keeps health unchanged when the optional Endpoints diagnostic read is denied", async () => {
		const fake = fakeClient();
		const diagnostics: unknown[] = [];
		const read = fake.client.read.bind(fake.client);
		const client = {
			...fake.client,
			read: async <T extends KubernetesObject>(
				kind: Parameters<typeof fake.client.read>[0],
				name: string,
			): Promise<T | null> => {
				if (kind === "Endpoints") throw new Error("forbidden");
				return (await read(kind, name)) as T | null;
			},
		};
		const operations = createMultiServiceRuntimeOperations({
			client,
			policy: { ...basePolicy, storageSize: "1Gi" },
			onHealthDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
		});
		const value = desired();
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await operations.apply(value);
		markWorkloadsReady(fake);
		expect(await operations.observe(value, identity)).toBe("healthy");
		expect(diagnostics.at(-1)).toMatchObject({ stage: "healthy" });
	});

	it("runs a migration Job before services and reuses its completed result", async () => {
		const fake = fakeClient();
		const diagnostics: unknown[] = [];
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			onHealthDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
			policy: {
				namespace: "agents",
				multiServiceResourceProfiles: [smallProfile],
				routeHostSuffix: "example.test",
				ingressClassName: "nginx",
				tlsSecretName: "tls",
				routeSelector: { "app.kubernetes.io/name": "ingress" },
			},
		});
		const value = desired(migrationManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		const identity = await operations.apply(value);
		const job = [...fake.resources.values()].find(
			(resource) => resource.kind === "Job",
		) as V1Job | undefined;
		expect(job?.spec?.activeDeadlineSeconds).toBe(300);
		expect(job?.spec?.template?.spec?.restartPolicy).toBe("Never");
		expect(
			[...fake.resources.values()].some(
				(resource) => resource.kind === "Deployment",
			),
		).toBe(false);
		expect(await operations.observe(value, identity)).toBe("unreachable");
		expect(diagnostics.at(-1)).toMatchObject({
			stage: "migration_pending",
			agentId: "agent-a",
		});
		if (!job) throw new Error("migration Job fixture missing");
		job.status = { succeeded: 1 };
		expect(await operations.observe(value, identity)).toBe("pending");
		await operations.apply(value);
		expect(
			[...fake.resources.values()].some(
				(resource) => resource.kind === "Deployment",
			),
		).toBe(true);
		const completedJob = fake.resources.get(`Job/${job.metadata?.name}`);
		await operations.apply(value);
		expect(fake.resources.get(`Job/${job.metadata?.name}`)).toBe(completedJob);
	});

	it("fails closed when the migration Job reports failure", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				namespace: "agents",
				multiServiceResourceProfiles: [smallProfile],
				routeHostSuffix: "example.test",
				ingressClassName: "nginx",
				tlsSecretName: "tls",
				routeSelector: { "app.kubernetes.io/name": "ingress" },
			},
		});
		const value = desired(migrationManifest);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		await operations.apply(value);
		const job = [...fake.resources.values()].find(
			(resource) => resource.kind === "Job",
		) as V1Job | undefined;
		if (!job) throw new Error("migration Job fixture missing");
		job.status = {
			failed: 1,
			conditions: [{ type: "Failed", status: "True" }],
		};
		await expect(operations.apply(value)).rejects.toBeInstanceOf(
			WorkloadPreflightRejectedErrorV1,
		);
		expect(await operations.observe(value, { uid: "u", generation: 1 })).toBe(
			"unhealthy",
		);
		expect(
			[...fake.resources.values()].some(
				(resource) => resource.kind === "Deployment",
			),
		).toBe(false);
	});
});

it("returns the server generation after writing the member snapshot", async () => {
	const fake = fakeClient();
	const replace = fake.client.replace.bind(fake.client);
	const client: WorkerKubernetesClientV1 = {
		...fake.client,
		async replace(object) {
			const current = fake.resources.get(
				`${object.kind}/${object.metadata?.name}`,
			);
			return replace({
				...object,
				metadata: {
					...object.metadata,
					generation: (current?.metadata?.generation ?? 0) + 1,
				},
			});
		},
	};
	const operations = createMultiServiceRuntimeOperations({
		client,
		policy: basePolicy,
	});
	const value = desired();
	if (!isMultiService(value)) throw new Error("invalid fixture");
	const identity = await operations.apply(value);
	markWorkloadsReady(fake);
	const live = fake.resources.get(
		`Deployment/${workloadResourceNameV1("agent-a")}-web`,
	);
	expect(identity).toEqual({
		uid: live?.metadata?.uid,
		generation: live?.metadata?.generation,
	});
	await expect(operations.observe(value, identity)).resolves.toBe("healthy");
	const repeated = await operations.apply(value);
	expect(repeated).toEqual(identity);
	await expect(operations.observe(value, repeated)).resolves.toBe("healthy");
});

it("publishes a selected multi-service system under one path and rejects manifest prefix overrides", async () => {
	const original = desired();

	const policy = {
		...basePolicy,
		pathRoutes: {
			origin: "https://apps.example.test",
			platformOrigin: "https://platform.example.test",
			tlsSecretName: "apps-tls",
			agentIds: [original.agentId],
		},
	};
	const route = workloadInteractionRouteV1(policy, original.agentId);
	const value = validateAgentWorkloadDesiredV1({
		...original,
		route: {
			...original.route,
			name: workloadResourceNameV1(original.agentId),
			...route,
		},
	});
	if (!isMultiService(value)) throw new Error("Expected multi-service fixture");
	const fake = fakeClient();
	const operations = createMultiServiceRuntimeOperations({
		client: fake.client,
		policy,
	});
	await operations.apply(value);
	await operations.promote(value);
	const ingress = await fake.client.read<
		import("@kubernetes/client-node").V1Ingress
	>("Ingress", workloadResourceNameV1(value.agentId));
	expect(ingress?.spec?.rules?.[0]?.host).toBe("apps.example.test");
	expect(ingress?.spec?.rules?.[0]?.http?.paths[0]?.path).toBe(
		route.interactionPath,
	);
	expect(ingress?.spec?.tls?.[0]?.secretName).toBe("apps-tls");
	const workloads = [...fake.resources.values()].filter(
		(x) => x.kind === "Deployment",
	) as V1Deployment[];
	expect(workloads.length).toBeGreaterThan(0);
	for (const workload of workloads)
		for (const container of workload.spec?.template.spec?.containers ?? [])
			expect(container.env).toContainEqual({
				name: publicBasePathEnvironmentV1,
				value: route.interactionPath,
			});
	const rejected = fakeClient();
	const contaminated = structuredClone(value);
	for (const resource of contaminated.multiService.resources)
		if (resource.kind === "Deployment")
			for (const container of resource.spec.template?.spec?.containers ?? [])
				container.env = [{ name: publicBasePathEnvironmentV1, value: "/" }];
	const restricted = createMultiServiceRuntimeOperations({
		client: rejected.client,
		policy,
	});
	await expect(restricted.apply(contaminated)).rejects.toThrow();
	expect(rejected.resources.size).toBe(0);
});

describe("multi-service deployment-authoritative placement (#4351)", () => {
	const eciPlacement = {
		nodeSelector: { type: "virtual-kubelet", "kubernetes.io/arch": "amd64" },
		tolerations: [
			{
				key: "virtual-kubelet.io/provider",
				operator: "Equal",
				value: "alibabacloud",
				effect: "NoSchedule",
			},
		],
	};
	const placedPolicy = (
		legacyUnplaced: "retain-until-lifecycle" | "reject",
	): MultiServiceRuntimePolicyV1 =>
		({
			...basePolicy,
			storageSize: "1Gi",
			agentWorkloadPlacement: { architecture: "amd64", legacyUnplaced },
		}) as MultiServiceRuntimePolicyV1;
	const podTemplates = (fake: ReturnType<typeof fakeClient>) =>
		[...fake.resources.values()]
			.filter((resource) =>
				["Deployment", "StatefulSet", "Job"].includes(resource.kind ?? ""),
			)
			.map((resource) => ({
				kind: resource.kind,
				name: resource.metadata?.name,
				spec: (resource as V1Deployment | V1StatefulSet | V1Job).spec?.template
					.spec,
			}));
	const migrationDesired = () => {
		const value = desired(
			MultiServiceManifestDocumentV1Schema.parse({
				...statefulManifest,
				resources: [
					...statefulManifest.resources,
					...migrationManifest.resources.filter((r) => r.kind === "Job"),
				],
			}),
		);
		if (!isMultiService(value))
			throw new Error("multi-service fixture invalid");
		return value;
	};
	async function applyReady(
		operations: ReturnType<typeof createMultiServiceRuntimeOperations>,
		fake: ReturnType<typeof fakeClient>,
		value: ReturnType<typeof migrationDesired>,
	) {
		await operations.apply(value);
		const job = [...fake.resources.values()].find(
			(r) => r.kind === "Job",
		) as V1Job;
		job.status = { succeeded: 1 };
		const identity = await operations.apply(value);
		markWorkloadsReady(fake);
		return identity;
	}

	it("injects the same ECI placement into every Deployment, StatefulSet and migration Job", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: placedPolicy("reject"),
		});
		const value = migrationDesired();
		const identity = await applyReady(operations, fake, value);
		const templates = podTemplates(fake);
		expect(templates.map((entry) => entry.kind).sort()).toEqual([
			"Deployment",
			"Job",
			"StatefulSet",
		]);
		for (const entry of templates) {
			expect(entry.spec?.nodeSelector).toEqual(eciPlacement.nodeSelector);
			expect(entry.spec?.tolerations).toEqual(eciPlacement.tolerations);
			expect(entry.spec?.affinity).toBeUndefined();
			expect(entry.spec?.runtimeClassName).toBeUndefined();
		}
		expect(await operations.observe(value, identity)).toBe("healthy");
	});

	it.each([
		[
			"extra selector",
			{ nodeSelector: { ...eciPlacement.nodeSelector, pool: "owner" } },
		],
		[
			"foreign toleration",
			{ tolerations: [...eciPlacement.tolerations, { operator: "Exists" }] },
		],
		["affinity", { affinity: { nodeAffinity: {} } }],
		["runtimeClassName", { runtimeClassName: "runc" }],
		["nodeName", { nodeName: "cn-hangzhou.10.0.0.12" }],
	])(
		"treats a member template with %s as drift in every mode",
		async (_name, patch) => {
			for (const mode of ["retain-until-lifecycle", "reject"] as const) {
				const fake = fakeClient();
				const operations = createMultiServiceRuntimeOperations({
					client: fake.client,
					policy: placedPolicy(mode),
				});
				const value = migrationDesired();
				const identity = await applyReady(operations, fake, value);
				const workload = [...fake.resources.values()].find(
					(resource) => resource.kind === "Deployment",
				) as V1Deployment;
				if (!workload.spec?.template.spec) throw new Error("missing template");
				Object.assign(workload.spec.template.spec, patch);
				expect(await operations.observe(value, identity)).toBe("drifted");
			}
		},
	);

	it("retains pre-placement services until one Agent lifecycle moves every service once", async () => {
		const fake = fakeClient();
		const value = migrationDesired();
		const legacy = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, storageSize: "1Gi" },
		});
		const identity = await applyReady(legacy, fake, value);
		for (const entry of podTemplates(fake)) {
			expect(entry.spec?.nodeSelector).toBeUndefined();
			expect(entry.spec?.tolerations).toBeUndefined();
		}
		const replaced: string[] = [];
		const replace = fake.client.replace.bind(fake.client);
		fake.client.replace = async (object) => {
			replaced.push(`${object.kind}/${object.metadata?.name}`);
			return replace(object);
		};
		const retained = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: placedPolicy("retain-until-lifecycle"),
		});
		expect(await retained.observe(value, identity)).toBe("healthy");
		expect(replaced).toEqual([]);
		expect(
			await createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: placedPolicy("reject"),
			}).observe(value, identity),
		).toBe("drifted");
		expect(replaced).toEqual([]);

		// One restart (next revision/fence) drives both member workloads once.
		const restarted = validateAgentWorkloadDesiredV1({
			...value,
			requestId: "restart-1",
			workloadRevision: 2,
			fence: 2,
		});
		if (!isMultiService(restarted)) throw new Error("invalid fixture");
		const next = await retained.apply(restarted);
		markWorkloadsReady(fake);
		const members = replaced.filter(
			(entry) =>
				entry.startsWith("Deployment/") || entry.startsWith("StatefulSet/"),
		);
		const templateWrites = new Map<string, number>();
		for (const entry of members)
			templateWrites.set(entry, (templateWrites.get(entry) ?? 0) + 1);
		const entryName = `${
			statefulManifest.entryServiceName === "web" ? "StatefulSet" : "Deployment"
		}/${workloadResourceNameV1(value.agentId)}-web`;
		// The entry also records the member identity snapshot (metadata only).
		for (const [name, count] of templateWrites)
			expect(count).toBe(name === entryName ? 2 : 1);
		expect([...templateWrites.keys()].sort()).toEqual(
			podTemplates(fake)
				.filter((entry) => entry.kind !== "Job")
				.map((entry) => `${entry.kind}/${entry.name}`)
				.sort(),
		);
		for (const entry of podTemplates(fake).filter((x) => x.kind !== "Job")) {
			expect(entry.spec?.nodeSelector).toEqual(eciPlacement.nodeSelector);
			expect(entry.spec?.tolerations).toEqual(eciPlacement.tolerations);
		}
		expect(await retained.observe(restarted, next)).toBe("healthy");
	});

	it("never adopts an unfinished migration Job without the exact placement", async () => {
		const fake = fakeClient();
		const value = migrationDesired();
		const legacy = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: { ...basePolicy, storageSize: "1Gi" },
		});
		await legacy.apply(value);
		const job = [...fake.resources.values()].find(
			(r) => r.kind === "Job",
		) as V1Job;
		expect(job.spec?.template.spec?.nodeSelector).toBeUndefined();
		const placed = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: placedPolicy("retain-until-lifecycle"),
		});
		// A formal lifecycle (new revision) cannot adopt an unfinished legacy Job.
		const restarted = validateAgentWorkloadDesiredV1({
			...value,
			requestId: "restart-1",
			workloadRevision: 2,
			fence: 2,
		});
		if (!isMultiService(restarted)) throw new Error("invalid fixture");
		await expect(placed.apply(restarted)).rejects.toThrow(
			"multi-service migration placement drifted",
		);
		expect(
			await createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: placedPolicy("reject"),
			}).observe(value, "pending"),
		).toBe("drifted");
		// A finished legacy Job has no running Pod; it is history, not drift.
		job.status = { succeeded: 1 };
		const identity = await placed.apply(restarted);
		markWorkloadsReady(fake);
		expect(await placed.observe(restarted, identity)).toBe("healthy");
	});

	it("an architecture change writes nothing until one Agent lifecycle adopts it (MUST-C)", async () => {
		const fake = fakeClient();
		const value = migrationDesired();
		const amd64 = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: placedPolicy("reject"),
		});
		const identity = await applyReady(amd64, fake, value);
		const replaced: string[] = [];
		const replace = fake.client.replace.bind(fake.client);
		fake.client.replace = async (object) => {
			replaced.push(`${object.kind}/${object.metadata?.name}`);
			return replace(object);
		};
		const arm64 = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...placedPolicy("reject"),
				agentWorkloadPlacement: {
					architecture: "arm64",
					legacyUnplaced: "reject",
				},
			} as MultiServiceRuntimePolicyV1,
		});
		expect(await arm64.observe(value, identity)).toBe("healthy");
		// Re-applying the same intent (same revision) is not a lifecycle either.
		await arm64.apply(value);
		expect(
			replaced.filter(
				(entry) =>
					entry.startsWith("Deployment/") || entry.startsWith("StatefulSet/"),
			),
		).toEqual([]);
		for (const entry of podTemplates(fake))
			expect(entry.spec?.nodeSelector?.["kubernetes.io/arch"]).toBe("amd64");
		const restarted = validateAgentWorkloadDesiredV1({
			...value,
			requestId: "restart-arm64",
			workloadRevision: 2,
			fence: 2,
		});
		if (!isMultiService(restarted)) throw new Error("invalid fixture");
		await arm64.apply(restarted);
		markWorkloadsReady(fake);
		for (const entry of podTemplates(fake).filter((x) => x.kind !== "Job"))
			expect(entry.spec?.nodeSelector?.["kubernetes.io/arch"]).toBe("arm64");
		expect(await arm64.observe(restarted, await arm64.apply(restarted))).toBe(
			"healthy",
		);
	});

	it("a drift repair (next revision, same fence) keeps the adopted architecture (round 2 MUST-3)", async () => {
		const fake = fakeClient();
		const value = migrationDesired();
		const amd64 = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: placedPolicy("reject"),
		});
		await applyReady(amd64, fake, value);
		const arm64 = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...placedPolicy("reject"),
				agentWorkloadPlacement: {
					architecture: "arm64",
					legacyUnplaced: "reject",
				},
			} as MultiServiceRuntimePolicyV1,
		});
		// Core's ordinary repair advances only the reconciliation revision.
		const repair = validateAgentWorkloadDesiredV1({
			...value,
			workloadRevision: 2,
		});
		if (!isMultiService(repair)) throw new Error("invalid fixture");
		await arm64.apply(repair);
		for (const entry of podTemplates(fake))
			expect(entry.spec?.nodeSelector?.["kubernetes.io/arch"]).toBe("amd64");
		const restarted = validateAgentWorkloadDesiredV1({
			...value,
			requestId: "restart-arm64",
			workloadRevision: 3,
			fence: 2,
		});
		if (!isMultiService(restarted)) throw new Error("invalid fixture");
		await arm64.apply(restarted);
		for (const entry of podTemplates(fake).filter((x) => x.kind !== "Job"))
			expect(entry.spec?.nodeSelector?.["kubernetes.io/arch"]).toBe("arm64");
	});

	it("repairs retained ECI services after the ACS default changes, but rejects ACS adoption before writes", async () => {
		const fake = fakeClient();
		const value = migrationDesired();
		const identity = await applyReady(
			createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: placedPolicy("reject"),
			}),
			fake,
			value,
		);
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: {
				...placedPolicy("reject"),
				agentWorkloadPlacement: {
					architecture: "amd64",
					compute: "acs",
					legacyUnplaced: "reject",
				},
			},
		});
		const member = podTemplates(fake).find(
			(entry) => entry.kind === "Deployment",
		)?.spec;
		if (!member?.nodeSelector) throw new Error("missing ECI fixture");
		member.nodeSelector.pool = "unexpected";
		expect(await operations.observe(value, identity)).toBe("drifted");
		const repair = validateAgentWorkloadDesiredV1({
			...value,
			workloadRevision: 2,
		});
		if (!isMultiService(repair)) throw new Error("invalid fixture");
		await operations.apply(repair);
		for (const entry of podTemplates(fake))
			expect(entry.spec?.nodeSelector).toEqual(eciPlacement.nodeSelector);
		const before = structuredClone([...fake.resources]);
		const restart = validateAgentWorkloadDesiredV1({
			...value,
			workloadRevision: 3,
			fence: 2,
		});
		if (!isMultiService(restart)) throw new Error("invalid fixture");
		await expect(operations.apply(restart)).rejects.toMatchObject({
			code: "policy",
		});
		expect([...fake.resources]).toEqual(before);
	});

	it.each([
		[
			"an extra nodeSelector",
			(spec: V1PodSpec) => {
				spec.nodeSelector = { ...spec.nodeSelector, pool: "owner" };
			},
		],
		[
			"a missing provider toleration",
			(spec: V1PodSpec) => {
				spec.tolerations = spec.tolerations?.filter(
					(entry) => entry.key !== "virtual-kubelet.io/provider",
				);
			},
		],
	])(
		"repairs %s on members under the original fence by restoring the recorded architecture (round 3)",
		async (_name, mutate) => {
			const fake = fakeClient();
			const value = migrationDesired();
			const amd64 = createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: placedPolicy("reject"),
			});
			const identity = await applyReady(amd64, fake, value);
			const members = () =>
				[...fake.resources.values()].filter((resource) =>
					["Deployment", "StatefulSet"].includes(resource.kind ?? ""),
				) as (V1Deployment | V1StatefulSet)[];
			for (const member of members()) {
				if (!member.spec?.template.spec) throw new Error("missing template");
				mutate(member.spec.template.spec);
			}
			const arm64 = createMultiServiceRuntimeOperations({
				client: fake.client,
				policy: {
					...placedPolicy("reject"),
					agentWorkloadPlacement: {
						architecture: "arm64",
						legacyUnplaced: "reject",
					},
				} as MultiServiceRuntimePolicyV1,
			});
			expect(await arm64.observe(value, identity)).toBe("drifted");
			const repair = validateAgentWorkloadDesiredV1({
				...value,
				workloadRevision: 2,
			});
			if (!isMultiService(repair)) throw new Error("invalid fixture");
			await arm64.apply(repair);
			expect(members()).toHaveLength(2);
			for (const member of members()) {
				expect(member.spec?.template.spec?.nodeSelector).toEqual(
					eciPlacement.nodeSelector,
				);
				expect(member.spec?.template.spec?.tolerations).toEqual(
					eciPlacement.tolerations,
				);
				expect(
					member.metadata?.annotations?.[
						"agent-infra.agora.io/agent-workload-placement"
					],
				).toBe("amd64");
			}
			const restarted = validateAgentWorkloadDesiredV1({
				...value,
				requestId: "restart-arm64",
				workloadRevision: 3,
				fence: 2,
			});
			if (!isMultiService(restarted)) throw new Error("invalid fixture");
			await arm64.apply(restarted);
			for (const member of members())
				expect(
					member.spec?.template.spec?.nodeSelector?.["kubernetes.io/arch"],
				).toBe("arm64");
		},
	);

	it("treats member ECI fields without the Worker record as drift", async () => {
		const fake = fakeClient();
		const operations = createMultiServiceRuntimeOperations({
			client: fake.client,
			policy: placedPolicy("retain-until-lifecycle"),
		});
		const value = migrationDesired();
		const identity = await applyReady(operations, fake, value);
		const workload = [...fake.resources.values()].find(
			(resource) => resource.kind === "Deployment",
		) as V1Deployment;
		delete workload.metadata?.annotations?.[
			"agent-infra.agora.io/agent-workload-placement"
		];
		expect(await operations.observe(value, identity)).toBe("drifted");
	});

	it("rejects an invalid deployment placement before any client call", () => {
		const fake = fakeClient();
		for (const agentWorkloadPlacement of [
			{ architecture: "amd64" },
			{
				architecture: "amd64",
				legacyUnplaced: "reject",
				runtimeClassName: "runv",
			},
			{ architecture: "riscv64", legacyUnplaced: "reject" },
		])
			expect(() =>
				createMultiServiceRuntimeOperations({
					client: fake.client,
					policy: {
						...basePolicy,
						agentWorkloadPlacement,
					} as unknown as MultiServiceRuntimePolicyV1,
				}),
			).toThrow("AGENT_WORKLOAD_PLACEMENT_INVALID");
		expect(fake.resources.size).toBe(0);
	});
});

it("rejects ACS for an unapproved multi-service template before creating any resource", async () => {
	const fake = fakeClient();
	const adapter = createMultiServiceRuntimeOperations({
		client: fake.client,
		policy: {
			...basePolicy,
			namespace: fake.client.namespace,
			agentWorkloadPlacement: {
				architecture: "amd64",
				compute: "acs",
				legacyUnplaced: "reject",
			},
		},
	});
	for (const replicas of [0, 1] as const) {
		const value = validateAgentWorkloadDesiredV1({
			...desired(),
			replicas,
			desiredState: replicas === 0 ? "stopped" : "running",
		});
		if (!isMultiService(value))
			throw new Error("missing multi-service fixture");
		await expect(adapter.apply(value)).rejects.toMatchObject({
			code: "policy",
		});
	}
	expect(fake.resources.size).toBe(0);
});
