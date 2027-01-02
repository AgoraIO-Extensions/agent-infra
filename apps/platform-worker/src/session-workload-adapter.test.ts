import { createHash } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	codexSessionExecutorAttestationV1,
	codexSessionExecutorBindingDigestV1,
	createCodexSessionExecutorBindingV1,
} from "@agent-infra/agent-runtime";
import {
	connectionConsumerProfileFingerprintV1,
	connectionSystemAccessFingerprintV1,
} from "@agent-infra/contracts/connection-consumer-profile";
import { runtimeOAuthConfigurationFingerprintV1 } from "@agent-infra/contracts/runtime/oauth-installation-node";
import type {
	SessionSandboxDeletionProgressV1,
	SessionSandboxLifecycleV1,
	SessionSandboxResourceIdentityV1,
} from "@agent-infra/platform-core";
import {
	sessionSandboxFileExchangeTokenV1,
	transitionExecutorInstanceV2,
} from "@agent-infra/platform-core";
import type {
	KubernetesObject,
	V1ContainerStatus,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
	V1Secret,
	V1Service,
} from "@kubernetes/client-node";
import { ObjectSerializer } from "@kubernetes/client-node/dist/gen/models/ObjectSerializer.js";
import { describe, expect, it, vi } from "vitest";
import { runtimeTlsFixture } from "../../../tests/runtime-tls-fixture.js";
import { parseRuntimeOAuthDynamicPublicationContractV1 } from "../../agent-runtime-host/src/runtime-oauth-dynamic-publication.js";

function required<T>(value: T | null | undefined): T {
	if (value === undefined || value === null)
		throw new Error("missing fixture value");
	return value;
}

import { provisionRuntimeOAuthFiles } from "../../agent-runtime-host/src/runtime-oauth-provisioning.js";

vi.mock("../../agent-runtime-host/src/standard-mcp-protection.js", () => ({
	assertStandardMcpProcessProtection: () => undefined,
	assertStandardMcpOriginalSessionV1: () => {},
}));

import {
	createRuntimeConnectionConsumerSnapshotV1,
	runtimeConnectionConsumerAnnotation,
	runtimeConnectionConsumerFileEnvironment,
	runtimeConnectionInstallationRevisionEnvironment,
	runtimeConnectionOAuthPublicationEnvironment,
} from "./connection-consumer-projection.js";
import {
	connectionManualPublicationProofV1,
	parseConnectionManualPublicationContractV1,
} from "./connection-manual-publication.js";
import { sessionScopeAttestationV1 } from "./container-boundary-attestation.js";
import type {
	WorkerKubernetesClientV1,
	WorkloadResourceKind,
} from "./kubernetes-client.js";
import { workloadResourceNameV1 } from "./kubernetes-runtime-adapter.js";
import {
	bindSessionSandboxCustomSecretMaterializationV1,
	createSessionSandboxWorkloadAdapterV1,
	hasSessionSandboxIdentityV1,
	type SessionSandboxAllocationV1,
	type SessionSandboxRuntimeInputV1,
	sessionSandboxExecutorReserveResourcesV1,
	sessionSandboxIdentityAnnotationsV1,
	sessionSandboxImageProjectionV1,
	sessionSandboxLabelsMatchV1,
	sessionSandboxLabelsV1,
	sessionSandboxReserveResourcesV1,
	sessionSandboxResourcesV1,
	sessionSandboxRuntimeContainerName,
	sessionSandboxSelectorMatchesV1,
	sessionSandboxServiceTokenV1,
	sessionSnapshotSecretNameV1,
} from "./session-workload-adapter.js";

type PvcSessionSandboxAllocation = SessionSandboxAllocationV1 & {
	checkpoint?: undefined;
};

import { nativeEgressFixture } from "./test-support/native-egress.js";
import {
	sessionSandboxDeploymentTokenFixture,
	sessionSandboxRuntimeInputFixture,
} from "./test-support/session-sandbox-v4.js";
import {
	type WorkloadEgressDestinationV1,
	workloadEgressRulesV1,
} from "./workload-network.js";
import { projectWorkspaceSnapshotMaterializerV1 } from "./workspace-snapshot-materializer.js";

const api = (namespace = "workload-test") => {
	const resources = new Map<string, KubernetesObject>();
	const key = (kind: string, name: string) => `${kind}/${name}`;
	const client: WorkerKubernetesClientV1 & {
		deleteResult: NonNullable<WorkerKubernetesClientV1["deleteResult"]>;
	} = {
		namespace,
		async read<T extends KubernetesObject>(
			kind: WorkloadResourceKind,
			name: string,
		): Promise<T | null> {
			return (resources.get(key(kind, name)) as T | undefined) ?? null;
		},
		async list<T extends KubernetesObject>(
			_kind: WorkloadResourceKind,
			_selector: string,
		): Promise<T[]> {
			return [];
		},
		async create<T extends KubernetesObject>(object: T): Promise<T> {
			object.metadata = {
				...object.metadata,
				uid: object.metadata?.uid ?? `uid-${resources.size}`,
				resourceVersion:
					object.metadata?.resourceVersion ?? String(resources.size + 1),
			};
			resources.set(
				key(object.kind ?? "", object.metadata?.name ?? ""),
				object,
			);
			return object;
		},
		async replace<T extends KubernetesObject>(object: T): Promise<T> {
			object.metadata = {
				...object.metadata,
				uid: object.metadata?.uid ?? `uid-${resources.size}`,
				resourceVersion:
					object.metadata?.resourceVersion ?? String(resources.size + 1),
			};
			resources.set(
				key(object.kind ?? "", object.metadata?.name ?? ""),
				object,
			);
			return object;
		},
		async delete(object: KubernetesObject) {
			resources.delete(key(object.kind ?? "", object.metadata?.name ?? ""));
		},
		async deleteResult(object: KubernetesObject) {
			resources.delete(key(object.kind ?? "", object.metadata?.name ?? ""));
			return "acknowledged" as const;
		},
	};
	return Object.assign(client, { resources });
};

const allocation: PvcSessionSandboxAllocation = {
	schemaVersion: 1,
	agentId: "agent-a",
	sessionId: "session-a",
	sandboxId: "sandbox-a",
	principal: { kind: "user", id: "actor-a" },
	channelId: "web",
	resourceName: "sandbox-sandbox-a",
	workspaceScope: "sandbox-a",
	generation: 3,
	resourceFence: 9,
	namespace: "workload-test",
	podName: "sandbox-sandbox-a",
	serviceName: "sandbox-sandbox-a",
	serviceAccountName: "sandbox-sandbox-a",
	pvcName: "sandbox-sandbox-a",
	networkPolicyName: "sandbox-sandbox-a",
	secretName: "sandbox-sandbox-a",
	egress: {},
	imageDigest: `registry.example.test/runtime@sha256:${"a".repeat(64)}`,
	authorizedIngressSelector: { component: "dispatcher" },
	containerPort: 8080,
	workspaceMountPath: "/workspace",
	resources: {
		requests: { cpu: "100m", memory: "128Mi" },
		limits: { cpu: "1", memory: "1Gi" },
	},
	storageSize: "1Gi",
	env: { SESSION_ID: "session-a" },
	runtime: sessionSandboxRuntimeInputFixture({
		agentId: "agent-a",
		namespace: "workload-test",
		sandboxId: "sandbox-a",
		codexContainerBoundaryEnabled: true,
	}),
	desiredState: "running",
};

const sdkCodexRuntime = {
	...required(allocation.runtime),
	transport: "paseo-sdk-pod" as const,
	codexContainerBoundaryEnabled: undefined,
	codexContainerBoundaryAttestation: undefined,
	sessionScopeAttestation: sessionScopeAttestationV1(
		required(allocation.runtime).serviceToken,
		"agent-a:session-a",
	),
};

it("renders a verified Pi checkpoint Sandbox without provisioning or mounting a PVC", async () => {
	const runtime = required(allocation.runtime);
	const origin = "http://platform-api.workload-test.svc:3000";
	const config = JSON.parse(runtime.modelConfiguration);
	for (const option of config.modelOptions) {
		option.protocol = "anthropic-messages-v1";
		option.authentication = "api-key";
	}
	const target = {
		...allocation,
		runtime: {
			...runtime,
			driver: "pi" as const,
			modelConfiguration: JSON.stringify(config),
			codexContainerBoundaryEnabled: undefined,
			codexContainerBoundaryAttestation: undefined,
			fileExchange: {
				origin,
				serviceToken: sessionSandboxFileExchangeTokenV1(
					sessionSandboxDeploymentTokenFixture,
					allocation,
				),
			},
		},
		egress: {
			fileExchangeEgress: [
				{
					destination: {
						namespace: "workload-test",
						podLabels: { component: "platform-api" },
					},
					port: 3000,
				},
			],
		},
		checkpoint: {
			volumeBytes: 16 * 1024 ** 3,
			ephemeralStorageBytes: 20 * 1024 ** 3,
			initImage: `registry.example.test/worker@sha256:${"b".repeat(64)}`,
		},
	};
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await adapter.apply(target);
	expect(
		[...client.resources.values()].map((resource) => resource.kind).sort(),
	).toEqual(["NetworkPolicy", "Pod", "Secret", "Service", "ServiceAccount"]);
	const pod = await client.read<V1Pod>("Pod", allocation.podName);
	expect(pod?.spec?.volumes).toContainEqual({
		name: "workspace",
		emptyDir: { sizeLimit: "17179869184" },
	});
	expect(
		pod?.spec?.volumes?.every((volume) => !volume.persistentVolumeClaim),
	).toBe(true);
	expect(pod?.spec?.initContainers?.[0]).toMatchObject({
		name: "workspace-checkpoint-restore",
		image: target.checkpoint.initImage,
		command: ["node", "/app/dist/workspaceCheckpointInit.mjs"],
	});
	if (!pod) throw new Error("Expected Pod");
	pod.status = {
		initContainerStatuses: [
			{
				name: "workspace-checkpoint-restore",
				image: target.checkpoint.initImage,
				imageID: target.checkpoint.initImage,
				ready: false,
				restartCount: 0,
				state: {
					terminated: {
						exitCode: 1,
						message: "WORKSPACE_CHECKPOINT_DIGEST_MISMATCH",
					},
				},
			},
		],
	};
	const confirmRestore = vi.fn().mockResolvedValue(true);
	const failed = await adapter.observe(target, [], "business", confirmRestore);
	expect(failed).toMatchObject({
		status: "observed",
		failureCode: "workspace.checkpoint_restore",
	});
	expect(failed.resources).toHaveLength(5);
	expect(confirmRestore).not.toHaveBeenCalled();
	const context = {
		sourceGeneration: target.generation,
		sourceResourceFence: target.resourceFence,
		targetGeneration: target.generation,
		targetResourceFence: target.resourceFence + 1,
	};
	const stopped = { ...target, desiredState: "stopped" as const };
	const receipt = await adapter.cleanup(stopped, failed.resources, {
		...context,
		recordDeletionProgress: async () => "committed",
	});
	expect(receipt.retainedPVC).toBeNull();
	expect(receipt.removed.map(({ resource }) => resource)).toEqual(
		expect.arrayContaining([...failed.resources]),
	);
	expect(client.resources.size).toBe(0);
	await expect(
		adapter.confirmStoppedSource(stopped, [], context),
	).resolves.toEqual({
		...receipt,
		removed: [],
	});
});

it("rejects a new ACS Session on the old Native business transport", async () => {
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await expect(
		adapter.apply({
			...allocation,
			sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
		}),
	).rejects.toMatchObject({ code: "policy" });
	expect(await client.read("Pod", allocation.podName)).toBeFalsy();
});

it("creates the Codex Session on its own ACS placement and keeps its original PVC", () => {
	const resources = sessionSandboxResourcesV1({
		...allocation,
		runtime: sdkCodexRuntime,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	});
	const pod = resources[5];
	expect(pod.metadata?.labels).toMatchObject({
		"alibabacloud.com/acs": "true",
		"alibabacloud.com/compute-class": "general-purpose",
	});
	expect(
		pod.metadata?.annotations?.[
			"network.alibabacloud.com/enable-network-policy-agent"
		],
	).toBe("true");
	expect(pod.spec?.nodeSelector).toEqual({
		type: "virtual-kubelet",
		"kubernetes.io/arch": "amd64",
	});
	expect(
		pod.spec?.volumes?.find((volume) => volume.name === "workspace")
			?.persistentVolumeClaim?.claimName,
	).toBe(allocation.pvcName);
});

it("rejects contradictory provider instance IDs on an existing ECI Session", async () => {
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	const target = { ...allocation, runtime: sdkCodexRuntime };
	await adapter.apply(target);
	const pod = required(await client.read<V1Pod>("Pod", target.podName));
	const annotations = required(pod.metadata?.annotations);
	pod.status = {
		phase: "Running",
		conditions: [{ type: "Ready", status: "True" }],
	};
	await expect(adapter.apply(target)).resolves.toBeDefined();
	annotations["k8s.aliyun.com/eci-instance-id"] = "eci-synthetic01";
	annotations["alibabacloud.com/instance-id"] = "eci-synthetic01";
	await expect(adapter.apply(target)).resolves.toBeDefined();
	const observed = await adapter.observe(target);
	expect(observed.status).toBe("ready");
	expect(observed.resources).toContainEqual(
		expect.objectContaining({ kind: "Pod", uid: pod.metadata?.uid }),
	);
	annotations["alibabacloud.com/instance-id"] = "acs-synthetic01";
	expect((await adapter.observe(target, observed.resources)).status).toBe(
		"unknown",
	);
	await expect(adapter.apply(target, observed.resources)).rejects.toMatchObject(
		{
			code: "conflict",
		},
	);
});

it("accepts ACS storage defaulting but rejects a different compute instance and CPU drift", async () => {
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	const target: PvcSessionSandboxAllocation = {
		...allocation,
		runtime: sdkCodexRuntime,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	};
	await adapter.apply(target);
	const pod = required(await client.read<V1Pod>("Pod", target.podName));
	pod.status = { phase: "Running" };
	pod.metadata!.annotations = {
		...pod.metadata!.annotations,
		"alibabacloud.com/instance-id": "acs-synthetic01",
	};
	pod.spec!.containers[0]!.resources!.requests!["ephemeral-storage"] = "30Gi";
	await expect(adapter.apply(target)).resolves.toBeDefined();
	pod.metadata!.annotations["alibabacloud.com/instance-id"] = "eci-synthetic01";
	await expect(adapter.apply(target)).rejects.toMatchObject({
		code: "conflict",
	});
	pod.metadata!.annotations["alibabacloud.com/instance-id"] = "acs-synthetic01";
	pod.spec!.containers[0]!.resources!.requests!.cpu = "2";
	await expect(adapter.apply(target)).rejects.toMatchObject({
		code: "conflict",
	});
});

it("rejects an ACS Session moved away from its deployment-owned virtual node placement", async () => {
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	const target: PvcSessionSandboxAllocation = {
		...allocation,
		runtime: sdkCodexRuntime,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
	};
	await adapter.apply(target);
	const pod = required(await client.read<V1Pod>("Pod", target.podName));
	if (!pod.spec) throw new Error("missing Pod spec");
	pod.spec.nodeSelector = { type: "platform" };
	await expect(adapter.apply(target)).rejects.toMatchObject({
		code: "conflict",
	});
});

it.each([
	{
		driver: "pi",
		companionCpuLimitPercent: undefined,
		limits: ["500m", "500m"],
	},
	{
		driver: "claude",
		companionCpuLimitPercent: undefined,
		limits: ["500m", "500m"],
	},
	{ driver: "acp", companionCpuLimitPercent: 80, limits: ["200m", "800m"] },
] as const)(
	"reconciles the approved $driver companion resources and ECI placement",
	async ({ driver, companionCpuLimitPercent, limits }) => {
		const runtime = allocation.runtime;
		if (!runtime) throw new Error("missing runtime fixture");
		const config = JSON.parse(runtime.modelConfiguration);
		for (const opt of config.modelOptions) {
			opt.protocol = "anthropic-messages-v1";
			opt.authentication = "api-key";
		}
		const target: PvcSessionSandboxAllocation = {
			...allocation,
			runtime: {
				...runtime,
				modelConfiguration: JSON.stringify(config),
				driver,
				transport: "paseo-sdk-pod",
				...(companionCpuLimitPercent && { companionCpuLimitPercent }),
				...(driver === "pi" && {
					browserWorkloadRevision: 7,
					sessionScopeAttestation: sessionScopeAttestationV1(
						runtime.serviceToken,
						allocation.agentId + ":" + allocation.sessionId,
					),
				}),
				codexContainerBoundaryEnabled: undefined,
				codexContainerBoundaryAttestation: undefined,
			},
			piSessionPlacement: { architecture: "amd64", legacyUnplaced: "reject" },
		};
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(target);
		const expected = await client.read<V1Pod>("Pod", target.podName);
		if (!expected?.spec) throw new Error("missing companion Pod");
		const readiness = expected.spec.containers[0]?.env?.find(
			(e) => e.name === "AGENT_INFRA_RUNTIME_READINESS_BINDING",
		);
		if (driver === "pi")
			expect(JSON.parse(readiness?.value ?? "null")).toEqual({
				agentId: target.agentId,
				workerId: runtime.workerId,
				workloadRevision: 7,
				fence: target.resourceFence,
				imageDigest: target.imageDigest.split("@")[1],
			});
		else expect(readiness).toBeUndefined();
		expect(
			expected.spec.containers.map((c) => c.resources?.limits?.cpu),
		).toEqual(limits);
		expect(
			expected.spec.containers.map((c) => c.resources?.requests?.cpu),
		).toEqual(["50m", "50m"]);
		expect(expected.spec?.nodeSelector).toEqual({
			type: "virtual-kubelet",
			"kubernetes.io/arch": "amd64",
		});
		expect(expected.spec?.tolerations).toContainEqual({
			key: "virtual-kubelet.io/provider",
			operator: "Equal",
			value: "alibabacloud",
			effect: "NoSchedule",
		});
		expected.spec.nodeName = "virtual-kubelet-cn-hangzhou-j";
		await expect(adapter.apply(target)).resolves.toMatchObject({
			sandboxId: target.sandboxId,
		});
		expected.spec.nodeName = "ordinary-node";
		await expect(adapter.apply(target)).rejects.toMatchObject({
			code: "conflict",
		});
	},
);

it.each(["pi", "codex", "claude", "acp"] as const)(
	"admits %s public Web beside Agent policies and rejects egress selecting its Session Pod",
	async (driver) => {
		const runtime = required(allocation.runtime);
		const config = JSON.parse(runtime.modelConfiguration);
		for (const option of config.modelOptions) {
			option.protocol =
				driver === "codex" ? "openai-responses-v1" : "anthropic-messages-v1";
			option.authentication = driver === "codex" ? "bearer" : "api-key";
		}
		const target: PvcSessionSandboxAllocation = {
			...allocation,
			runtime: {
				...runtime,
				driver,
				transport: "paseo-sdk-pod",
				modelConfiguration: JSON.stringify(config),
				codexContainerBoundaryEnabled: undefined,
				codexContainerBoundaryAttestation: undefined,
				browserWorkloadRevision: 1,
				sessionScopeAttestation: sessionScopeAttestationV1(
					runtime.serviceToken,
					"agent-a:session-a",
				),
			},
			egress: {
				nativeEgress: {
					mode: "public-web",
					protectedNetworks: nativeEgressFixture().protectedNetworks,
				},
			},
		};
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		if (driver === "codex") {
			await expect(adapter.apply(target)).rejects.toMatchObject({
				code: "policy",
			});
			return;
		}
		const ownerKey = "agent-infra.agora.io/agent";
		const agentPolicy: V1NetworkPolicy = {
			metadata: { name: "other-agent" },
			spec: {
				podSelector: { matchLabels: { [ownerKey]: "other-agent" } },
				policyTypes: ["Egress"],
				egress: [{}],
			},
		};
		client.list = async () => [agentPolicy] as never;
		const create = client.create.bind(client);
		let addOwnerOnCreate = true;
		client.create = async (object) => {
			if (object.kind === "Pod") {
				expect((object as V1Pod).spec?.schedulingGates).toEqual([
					{ name: "agent-infra.agora.io/session-egress" },
				]);
				if (addOwnerOnCreate)
					required(object.metadata?.labels)[ownerKey] = "other-agent";
			}
			return create(object);
		};
		await expect(adapter.apply(target)).rejects.toMatchObject({
			code: "policy",
		});
		const held = required(await client.read<V1Pod>("Pod", target.podName));
		expect(held.spec?.schedulingGates).toHaveLength(1);
		delete required(held.metadata?.labels)[ownerKey];
		addOwnerOnCreate = false;
		await adapter.apply(target);
		const pod = required(await client.read<V1Pod>("Pod", target.podName));
		expect(pod.spec?.schedulingGates ?? []).toEqual([]);
		const livePolicy = required(
			await client.read<V1NetworkPolicy>(
				"NetworkPolicy",
				target.networkPolicyName,
			),
		);
		const policyMetadata = required(livePolicy.metadata);
		const podSpec = required(pod.spec);
		policyMetadata.deletionTimestamp = new Date();
		podSpec.schedulingGates = [{ name: "agent-infra.agora.io/session-egress" }];
		await expect(adapter.apply(target)).rejects.toMatchObject({
			code: "policy",
		});
		delete policyMetadata.deletionTimestamp;
		delete podSpec.schedulingGates;
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		expect((await adapter.observe(target)).status).toBe("ready");
		const labels = required(pod.metadata?.labels);
		const managed = "agent-infra.agora.io/managed";
		delete labels[managed];
		await expect(adapter.observe(target)).rejects.toMatchObject({
			code: "policy",
		});
		labels[managed] = "session-sandbox-v1";
		for (const requirement of [
			{ key: ownerKey, operator: "Exists" },
			{ key: ownerKey, operator: "In", values: ["other-agent"] },
		]) {
			required(agentPolicy.spec).podSelector = {
				matchExpressions: [requirement],
			};
			expect((await adapter.observe(target)).status).toBe("ready");
		}
		client.list = async () => [];
		labels[ownerKey] = "other-agent";
		await expect(adapter.apply(target)).rejects.toMatchObject({
			code: "policy",
		});
		await expect(adapter.observe(target)).rejects.toMatchObject({
			code: "policy",
		});
		delete labels[ownerKey];
		client.list = async () => [agentPolicy] as never;
		required(agentPolicy.spec).podSelector = {
			matchLabels: { "agent-infra.agora.io/managed": "session-sandbox-v1" },
		};
		await expect(adapter.apply(target)).rejects.toMatchObject({
			code: "policy",
		});
		await expect(adapter.observe(target)).rejects.toMatchObject({
			code: "policy",
		});
	},
);

it("projects the formal Codex Session identity and rejects preview inputs before creating a Pod", async () => {
	const namespace = "agent-infra";
	const digest = `sha256:${"a".repeat(64)}`;
	const base = sessionSandboxRuntimeInputFixture({
		...allocation,
		namespace,
		imageDigest: digest,
	});
	const runtime = {
		...base,
		archiveReadinessWorkloadRevision: 1,
		transport: "paseo-sdk-pod" as const,
		sessionScopeAttestation: sessionScopeAttestationV1(
			base.serviceToken,
			"agent-a:session-a",
		),
	};
	const target = {
		...allocation,
		namespace,
		imageDigest: `registry.example.test/prod/agent-runtime-codex@${digest}`,
		runtime,
	};
	const client = api(namespace);
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	for (const change of [
		{ transport: undefined },
		{ archiveReadinessWorkloadRevision: undefined },
		{
			modelConfiguration: JSON.stringify({
				...JSON.parse(runtime.modelConfiguration),
				paseoStdioCandidate: {
					provider: "codex",
					sha256: "a".repeat(64),
					validUntil: Date.now() + 60_000,
					sourceCommit: "b".repeat(40),
				},
			}),
		},
	]) {
		await expect(
			adapter.apply({ ...target, runtime: { ...runtime, ...change } }),
		).rejects.toMatchObject({ code: "policy" });
		expect(await client.read("Pod", target.podName)).toBeFalsy();
	}
	await adapter.apply(target);
	const pod = required(await client.read<V1Pod>("Pod", target.podName));
	const host = required(pod.spec?.containers[0]);
	expect(host.env).toContainEqual({
		name: "AGENT_INFRA_RUNTIME_NAMESPACE",
		valueFrom: {
			fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" },
		},
	});
	expect(host.env).toContainEqual({
		name: "AGENT_INFRA_RUNTIME_PROVIDER_IMAGE_DIGEST",
		value: digest,
	});
	expect(pod.spec?.containers.map(({ image }) => image)).toEqual([
		target.imageDigest,
		target.imageDigest,
	]);
	expect(pod.spec?.containers[1]?.env).toEqual([
		{ name: "AGENT_INFRA_PASEO_PROVIDER", value: "codex" },
	]);
	expect(
		pod.spec?.volumes?.some((volume) => volume.name === "paseo-stdio"),
	).toBe(false);
});

it("isolates the SDK Codex companion from Host Secrets and native executor bindings", async () => {
	const serviceToken = required(allocation.runtime).serviceToken;
	const target: PvcSessionSandboxAllocation = {
		...allocation,
		maintenanceView: true,
		runtime: {
			...required(allocation.runtime),
			transport: "paseo-sdk-pod",
			codexContainerBoundaryEnabled: undefined,
			codexContainerBoundaryAttestation: undefined,
			sessionScopeAttestation: sessionScopeAttestationV1(
				serviceToken,
				"agent-a:session-a",
			),
		},
	};
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await adapter.apply(target);
	const pod = required(await client.read<V1Pod>("Pod", target.podName));
	const host = required(pod.spec?.containers[0]);
	const companion = required(pod.spec?.containers[1]);
	const view = {
		name: "deployment-view",
		mountPath: "/opt/agent/deployment-view/published/files",
		subPath: target.sandboxId + "/codex-project",
		readOnly: true,
	};
	expect(host.volumeMounts).toContainEqual(view);
	expect(companion.volumeMounts).toContainEqual(view);
	expect(host.env).toContainEqual({
		name: "AGENT_INFRA_CODEX_PROJECT_INSTRUCTIONS",
		value: "true",
	});
	expect(companion.volumeMounts).toContainEqual({
		name: "codex-skill-catalog",
		mountPath: "/run/codex-skill-catalog",
		readOnly: true,
	});
	expect(companion.env).toEqual([
		{ name: "AGENT_INFRA_PASEO_PROVIDER", value: "codex" },
	]);
	expect(
		companion.volumeMounts?.every((mount) => !mount.name.includes("secret")),
	).toBe(true);
	expect(companion.volumeMounts).toContainEqual(
		expect.objectContaining({
			mountPath: "/var/lib/pi-state",
			subPath: "pi-paseo-state",
		}),
	);
	expect(pod.spec?.shareProcessNamespace).toBe(false);
	expect(host.env).toContainEqual({
		name: "AGENT_INFRA_RUNTIME_TRANSPORT",
		value: "paseo-sdk-pod",
	});
	expect(
		host.env?.some(
			(entry) =>
				entry.name.includes("EXECUTOR") ||
				entry.name.includes("CONTAINER_BOUNDARY"),
		),
	).toBe(false);
	for (const override of [
		{ sessionScopeAttestation: undefined },
		{ codexContainerBoundaryEnabled: true },
	]) {
		await expect(
			adapter.apply({
				...target,
				runtime: { ...required(target.runtime), ...override },
			}),
		).rejects.toMatchObject({ code: "policy" });
	}
});

it("runs both SDK Codex containers on ACS and validates their full resource envelope", async () => {
	const runtime = required(allocation.runtime);
	const target: PvcSessionSandboxAllocation = {
		...allocation,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
		runtime: {
			...runtime,
			transport: "paseo-sdk-pod",
			codexContainerBoundaryEnabled: undefined,
			codexContainerBoundaryAttestation: undefined,
			sessionScopeAttestation: sessionScopeAttestationV1(
				runtime.serviceToken,
				"agent-a:session-a",
			),
		},
	};
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await adapter.apply(target);
	const pod = required(await client.read<V1Pod>("Pod", target.podName));
	expect(pod.spec?.containers.map((container) => container.name)).toEqual([
		"runtime",
		"pi-paseo",
	]);
	expect(pod.metadata?.labels?.["alibabacloud.com/acs"]).toBe("true");
	pod.status = { phase: "Running" };
	pod.metadata!.annotations = {
		...pod.metadata!.annotations,
		"alibabacloud.com/instance-id": "acs-sdk01",
	};
	for (const container of required(pod.spec).containers)
		container.resources!.requests!["ephemeral-storage"] = "30Gi";
	await expect(adapter.apply(target)).resolves.toBeDefined();
	const current = required(await client.read<V1Pod>("Pod", target.podName));
	current.spec!.containers[1]!.resources!.limits!.cpu = "2";
	await expect(adapter.apply(target)).rejects.toMatchObject({
		code: "conflict",
	});
});

it("keeps the empty installation receiver on both cold and reserve Hosts", () => {
	const configuration = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		audience: "connection-api",
		egressProfile: { ref: "approved-egress", revision: "r1" },
		issuer: "https://connection.example.test/",
		oauthCallbackUrl: "https://platform.example.test/connection/callback",
	};
	const connectionInstallBootstrap = {
		port: 3443,
		workerOrigin: "https://install-worker.workload-test.svc:3444/",
		apiSelector: { component: "platform-api" },
		clientName: "Agent platform",
		configuration,
		approval: {
			schemaVersion: 1,
			configFingerprint: connectionSystemAccessFingerprintV1(configuration),
			egressEnforced: true,
			source: { ref: "approval", revision: "r1" },
		},
		installToken: "install-readback-canary-Z9Z9Z9Z9Z9Z9Z9Z9Z9Z",
		tlsSecretRef: {
			name: "session-tls",
			certKey: "tls.crt",
			keyKey: "tls.key",
		},
		callbackAuthSecretRef: { name: "callback-auth", key: "auth" },
		workerCaSecretRef: { name: "worker-ca", key: "ca.crt" },
	};
	const {
		principal: _principal,
		channelId: _channel,
		...unclaimed
	} = allocation;
	const cold = sessionSandboxResourcesV1({
		...allocation,
		connectionInstallBootstrap,
	});
	const reserve = sessionSandboxReserveResourcesV1({
		...unclaimed,
		generation: 1,
		resourceFence: 1,
		connectionInstallBootstrap,
	});
	for (const [, , policy, service, secret, pod] of [cold, reserve]) {
		expect(pod.spec?.containers[0]?.ports).toContainEqual({
			name: "oauth",
			containerPort: 3443,
			protocol: "TCP",
		});
		expect(service.spec?.ports).toContainEqual({
			name: "oauth",
			port: 3443,
			targetPort: 3443,
		});
		expect(policy.spec?.egress).toContainEqual({
			to: [
				{ podSelector: { matchLabels: allocation.authorizedIngressSelector } },
			],
			ports: [{ protocol: "TCP", port: 3444 }],
		});
		expect(
			pod.spec?.initContainers?.some(
				(container) => container.name === "runtime-oauth-provision",
			),
		).toBe(true);
		expect(JSON.stringify(pod)).not.toContain(
			connectionInstallBootstrap.installToken,
		);
		expect(JSON.stringify(pod)).not.toContain("actor-a");
		expect(secret.data?.["connection-install-readback-token"]).toBe(
			Buffer.from(connectionInstallBootstrap.installToken).toString("base64"),
		);
	}
	expect(() =>
		sessionSandboxResourcesV1({
			...allocation,
			connectionInstallBootstrap: {
				...connectionInstallBootstrap,
				workerOrigin: "http://install-worker.workload-test.svc:3444/",
			},
		}),
	).toThrow();
});

it("asserts the OpenCode/Pi MCP bridge on the manual install route only for a supported standard template", () => {
	const configuration = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		audience: "connection-api",
		egressProfile: { ref: "approved-egress", revision: "r1" },
		issuer: "https://connection.example.test/",
		oauthCallbackUrl: "https://platform.example.test/connection/callback",
	};
	const bootstrap = {
		port: 3443,
		workerOrigin: "https://install-worker.workload-test.svc:3444/",
		apiSelector: { component: "platform-api" },
		clientName: "Agent platform",
		configuration,
		approval: {
			schemaVersion: 1,
			configFingerprint: connectionSystemAccessFingerprintV1(configuration),
			egressEnforced: true,
			source: { ref: "approval", revision: "r1" },
		},
		installToken: "install-readback-canary-Z9Z9Z9Z9Z9Z9Z9Z9Z9Z",
		tlsSecretRef: {
			name: "session-tls",
			certKey: "tls.crt",
			keyKey: "tls.key",
		},
		callbackAuthSecretRef: { name: "callback-auth", key: "auth" },
		workerCaSecretRef: { name: "worker-ca", key: "ca.crt" },
	};
	const env = (templateBinding?: {
		driver: "codex" | "claude" | "acp" | "pi";
		templateId: string;
	}) =>
		Object.fromEntries(
			(
				sessionSandboxResourcesV1({
					...allocation,
					connectionInstallBootstrap: { ...bootstrap, templateBinding },
				}).find((resource) => resource.kind === "Pod") as V1Pod
			).spec?.containers[0]?.env?.map((item) => [item.name, item.value]) ?? [],
		);
	expect(env({ driver: "acp", templateId: "opencode" })).toMatchObject({
		AGENT_INFRA_RUNTIME_ACP_MCP_BRIDGE: "verified-v1",
	});
	expect(env({ driver: "pi", templateId: "pi" })).toMatchObject({
		AGENT_INFRA_RUNTIME_PI_MCP_BRIDGE: "verified-v1",
	});
	for (const binding of [
		undefined,
		{ driver: "codex" as const, templateId: "codex" },
		{ driver: "claude" as const, templateId: "claude" },
		{ driver: "acp" as const, templateId: "other" },
	]) {
		const values = env(binding);
		expect(values).not.toHaveProperty("AGENT_INFRA_RUNTIME_ACP_MCP_BRIDGE");
		expect(values).not.toHaveProperty("AGENT_INFRA_RUNTIME_PI_MCP_BRIDGE");
	}
});

describe("#4199 C2 publication contract on the Session Host", () => {
	const configuration = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		audience: "connection-api",
		egressProfile: { ref: "approved-egress", revision: "r1" },
		issuer: "https://connection.example.test/",
		oauthCallbackUrl: "https://platform.example.test/connection/callback",
	};
	const connectionInstallBootstrap = {
		port: 3443,
		workerOrigin: "https://install-worker.workload-test.svc:3444/",
		apiSelector: { component: "platform-api" },
		clientName: "Agent platform",
		configuration,
		approval: {
			schemaVersion: 1,
			configFingerprint: connectionSystemAccessFingerprintV1(configuration),
			egressEnforced: true,
			source: { ref: "approval", revision: "r1" },
		},
		installToken: "install-readback-canary-Z9Z9Z9Z9Z9Z9Z9Z9Z9Z",
		tlsSecretRef: {
			name: "session-tls",
			certKey: "tls.crt",
			keyKey: "tls.key",
		},
		callbackAuthSecretRef: { name: "callback-auth", key: "auth" },
		workerCaSecretRef: { name: "worker-ca", key: "ca.crt" },
	};
	const publicationContract = JSON.stringify({
		serviceRef: "connection-mcp",
		contract: {
			ref: "connection-mcp-publication",
			revision: "1",
			serverInfo: { name: "connection", version: "1.0.0" },
			tools: [{ name: "list_actions", succeededResultSchema: {} }],
		},
		toolDeclarations: [
			{
				name: "list_actions",
				description: "List actions.",
				inputSchema: { type: "object" },
			},
		],
	});
	const name = "AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_PUBLICATION_CONTRACT";
	const declared: PvcSessionSandboxAllocation = {
		...allocation,
		connectionInstallBootstrap: {
			...connectionInstallBootstrap,
			publicationContract,
		},
	};
	const undeclared: PvcSessionSandboxAllocation = {
		...allocation,
		connectionInstallBootstrap,
	};
	const hostEnv = (selected: PvcSessionSandboxAllocation) =>
		sessionSandboxResourcesV1(selected)[5].spec?.containers[0]?.env ?? [];
	it("hands the contract to the Host only when the render carries it", () => {
		const value = hostEnv(declared).find((e) => e.name === name)?.value;
		expect(value).toBe(publicationContract);
		// The Host takes exactly this value as its deployment contract (#4337 parser).
		expect(parseRuntimeOAuthDynamicPublicationContractV1(value)).toEqual(
			JSON.parse(publicationContract),
		);
		expect(hostEnv(undeclared).some((e) => e.name === name)).toBe(false);
		for (const pod of [declared, undeclared].map(
			(selected) => sessionSandboxResourcesV1(selected)[5],
		))
			expect(
				pod.spec?.initContainers?.some((c) =>
					c.env?.some((e) => e.name === name),
				),
			).toBe(false);
		expect(() =>
			sessionSandboxResourcesV1({
				...declared,
				connectionInstallBootstrap: {
					...connectionInstallBootstrap,
					publicationContract: "x".repeat(65_537),
				},
			}),
		).toThrow();
	});

	// The Worker decides once, when it creates the Pod, and proves that decision on the Pod
	// for this Sandbox incarnation (connectionManualPublicationProofV1). Production order:
	// apply, then observe; retries without a recorded Pod UID take the same path.
	const key = "fixture-deployment-service-token";
	const where = {
		namespace: allocation.namespace,
		sandboxId: allocation.sandboxId,
		generation: allocation.generation,
		resourceFence: allocation.resourceFence,
	};
	const proven = (contract?: string): PvcSessionSandboxAllocation => ({
		...allocation,
		runtime: sdkCodexRuntime,
		connectionInstallBootstrap: {
			...connectionInstallBootstrap,
			...(contract === undefined ? {} : { publicationContract: contract }),
			publicationProof: connectionManualPublicationProofV1(key, {
				...where,
				...(contract === undefined ? {} : { contract }),
			}),
		},
	});
	const changed = (edit: (value: Record<string, any>) => void) => {
		const value = JSON.parse(publicationContract);
		edit(value);
		const text = JSON.stringify(value);
		// Each variant is a well-formed contract the Worker would accept on its own.
		expect(
			parseConnectionManualPublicationContractV1(text, {
				ref: "connection-mcp-publication",
				revision: "1",
			}).status,
		).toBe("valid");
		return text;
	};
	const declaredHost = proven(publicationContract);
	const undeclaredHost = proven();
	const contractOf = (pod: V1Pod | null) =>
		pod?.spec?.containers[0]?.env?.find((e) => e.name === name)?.value;
	const runningPod = async (
		client: ReturnType<typeof api>,
		created: PvcSessionSandboxAllocation,
	) => {
		const pod = await client.read<V1Pod>("Pod", created.podName);
		if (!pod) throw Error("Missing Pod");
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		return pod;
	};
	it("reconciles the same admitted Codex SDK ECI Pod and PVC with the trusted placement", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const request = {
			...undeclaredHost,
			env: {},
			runtime: sdkCodexRuntime,
			resources: {
				requests: {
					cpu: "100m",
					memory: "128Mi",
					"ephemeral-storage": "256Mi",
				},
				limits: { cpu: "1", memory: "2Gi", "ephemeral-storage": "1Gi" },
			},
		};
		await adapter.apply(request);
		const created = required(await client.read<V1Pod>("Pod", request.podName));
		const raw = ObjectSerializer.serialize(created, "V1Pod", "");
		expect(raw.spec.nodeSelector).toBeUndefined();
		expect(raw.spec.tolerations).toBeUndefined();
		raw.spec.nodeSelector = {
			type: "virtual-kubelet",
			"kubernetes.io/arch": "amd64",
		};
		raw.spec.tolerations = [
			{
				key: "node.kubernetes.io/not-ready",
				operator: "Exists",
				effect: "NoExecute",
			},
			{
				key: "node.kubernetes.io/unreachable",
				operator: "Exists",
				effect: "NoExecute",
			},
			{
				key: "virtual-kubelet.io/provider",
				operator: "Equal",
				value: "alibabacloud",
				effect: "NoSchedule",
			},
		];
		raw.spec.nodeName = "virtual-kubelet-test";
		for (const container of raw.spec.containers) {
			container.resources.requests = {
				cpu: "50m",
				memory: "67108864",
				"ephemeral-storage": "134217728",
			};
			container.resources.limits = {
				cpu: "500m",
				memory: "1073741824",
				"ephemeral-storage": "536870912",
			};
		}
		raw.metadata.annotations["k8s.aliyun.com/eci-instance-id"] =
			"eci-synthetic01";
		raw.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const admitted = ObjectSerializer.deserialize(
			JSON.parse(JSON.stringify(raw)),
			"V1Pod",
			"",
		) as V1Pod;
		client.resources.set(`Pod/${request.podName}`, admitted);
		const pvc = required(
			await client.read<V1PersistentVolumeClaim>(
				"PersistentVolumeClaim",
				request.pvcName,
			),
		);
		pvc.status = { phase: "Bound" };
		const create = vi.spyOn(client, "create");
		const replace = vi.spyOn(client, "replace");
		const deleteResource = vi.spyOn(client, "delete");
		await expect(adapter.apply(request)).rejects.toMatchObject({
			code: "conflict",
		});
		const desired = {
			...request,
			piSessionPlacement: {
				architecture: "amd64",
				legacyUnplaced: "reject",
			} as const,
		};
		await adapter.apply(desired);
		const observation = await adapter.observe(desired);
		expect(observation.status).toBe("ready");
		expect(observation.resources).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "Pod", uid: admitted.metadata?.uid }),
				expect.objectContaining({
					kind: "PersistentVolumeClaim",
					uid: pvc.metadata?.uid,
				}),
			]),
		);
		const mutations: Record<string, (pod: V1Pod) => void> = {
			"wrong architecture": (pod) => {
				required(required(pod.spec).nodeSelector)["kubernetes.io/arch"] =
					"arm64";
			},
			"foreign toleration": (pod) => {
				required(required(pod.spec).tolerations).push({ operator: "Exists" });
			},
			"wrong compute": (pod) => {
				required(required(pod.metadata).annotations)[
					"k8s.aliyun.com/eci-instance-id"
				] = "acs-synthetic01";
			},
			"wrong digest": (pod) => {
				required(required(pod.spec).containers[1]).image =
					`registry.example.test/runtime@sha256:${"b".repeat(64)}`;
			},
			"wrong budget": (pod) => {
				required(
					required(required(required(pod.spec).containers[0]).resources).limits,
				).cpu = "2";
			},
			"wrong PVC": (pod) => {
				const volume = required(
					pod.spec?.volumes?.find(({ name }) => name === "workspace"),
				);
				required(volume.persistentVolumeClaim).claimName = "other-session";
			},
			"foreign Session": (pod) => {
				required(required(pod.metadata).annotations)[
					"agent-infra.agora.io/session-id"
				] = "other-session";
			},
			"wrong fence": (pod) => {
				required(required(pod.metadata).annotations)[
					"agent-infra.agora.io/fence"
				] = "10";
			},
			"foreign UID": (pod) => {
				required(pod.metadata).uid = "other-pod";
			},
		};
		for (const [reason, mutate] of Object.entries(mutations)) {
			const drifted = structuredClone(admitted);
			mutate(drifted);
			client.resources.set(`Pod/${request.podName}`, drifted);
			await expect(
				adapter.apply(desired, observation.resources),
				reason,
			).rejects.toMatchObject({ code: "conflict" });
			expect(
				await adapter.observe(desired, observation.resources),
				reason,
			).toMatchObject({
				status: "unknown",
			});
		}
		client.resources.set(`Pod/${request.podName}`, admitted);
		await expect(
			adapter.apply(desired, observation.resources),
		).resolves.toMatchObject({
			sandboxId: request.sandboxId,
			resourceFence: request.resourceFence,
		});
		expect(create).not.toHaveBeenCalled();
		expect(replace).not.toHaveBeenCalled();
		expect(deleteResource).not.toHaveBeenCalled();
	});
	it("keeps the Pod's proven decision through unbinding, association and contract withdrawal", async () => {
		expect(
			(sessionSandboxResourcesV1(declaredHost)[5] as V1Pod).metadata
				?.annotations?.["agent-infra.agora.io/connection-publication-proof"],
		).toBe(declaredHost.connectionInstallBootstrap?.publicationProof);

		// Kept: unbinding, a later association, and a withdrawn or changed deployment contract
		// leave the Pod as created (Spec §13.5.6: the original Thread keeps its declaration).
		for (const [created, laters] of [
			[
				declaredHost,
				[
					undeclaredHost,
					proven(changed((v) => (v.serviceRef = "next-release"))),
				],
			],
			[undeclaredHost, [declaredHost]],
		] as const) {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({
				client,
				connectionPublicationProofKey: key,
			});
			await adapter.apply(created);
			const pod = await runningPod(client, created);
			const uid = pod.metadata?.uid;
			expect((await adapter.observe(created)).status).toBe("ready");
			for (const later of laters)
				for (let retry = 0; retry < 2; retry += 1) {
					await adapter.apply(later, []);
					expect((await adapter.observe(later)).status).toBe("ready");
				}
			const kept = await client.read<V1Pod>("Pod", created.podName);
			expect(kept?.metadata?.uid).toBe(uid);
			expect(contractOf(kept)).toBe(
				created.connectionInstallBootstrap?.publicationContract,
			);
			// Any other drift of the same Pod is still found.
			const host = pod.spec?.containers[0];
			if (!host) throw Error("Missing Host");
			host.env = [...(host.env ?? []), { name: "FORGED", value: "1" }];
			expect((await adapter.observe(laters[0])).status).toBe("unknown");
			await expect(adapter.apply(laters[0])).rejects.toThrow();
		}
	});

	it("refuses a contract or a removal the live Pod cannot prove", async () => {
		// Refused: a same-owned Pod rebuilt under a new UID before any Pod UID was recorded,
		// carrying the original proof but another well-formed contract, or no contract.
		for (const forge of [
			changed((v) => (v.serviceRef = "other-service")),
			changed((v) => {
				v.contract.tools[0].name = "run_anything";
				v.toolDeclarations[0].name = "run_anything";
			}),
			changed((v) => {
				v.toolDeclarations[0].inputSchema = {
					type: "object",
					properties: { command: { type: "string" } },
				};
			}),
			changed((v) => {
				v.contract.tools[0].succeededResultSchema = { type: "string" };
			}),
			undefined,
		]) {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({
				client,
				connectionPublicationProofKey: key,
			});
			await adapter.apply(declaredHost);
			const pod = await runningPod(client, declaredHost);
			const forged = structuredClone(pod);
			const host = forged.spec?.containers[0];
			if (!host) throw Error("Missing Host");
			host.env = (host.env ?? []).flatMap((e) =>
				e.name !== name
					? [e]
					: forge === undefined
						? []
						: [{ name, value: forge }],
			);
			await client.delete(pod);
			await client.create({
				...forged,
				metadata: {
					...forged.metadata,
					uid: "uid-forged",
					resourceVersion: "9",
				},
			});
			for (const later of forge === undefined
				? [declaredHost]
				: [declaredHost, undeclaredHost]) {
				await expect(adapter.apply(later, [])).rejects.toThrow();
				expect((await adapter.observe(later)).status).toBe("unknown");
			}
		}

		// A proof made for another Sandbox incarnation or under another key proves nothing,
		// and without the key the comparison stays strict.
		for (const [proofKey, binding] of [
			[key, { ...where, resourceFence: where.resourceFence + 1 }],
			["another-deployment-token", where],
		] as const) {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({
				client,
				connectionPublicationProofKey: key,
			});
			await adapter.apply({
				...declaredHost,
				connectionInstallBootstrap: {
					...connectionInstallBootstrap,
					publicationContract,
					publicationProof: connectionManualPublicationProofV1(proofKey, {
						...binding,
						contract: publicationContract,
					}),
				},
			});
			await runningPod(client, declaredHost);
			await expect(adapter.apply(undeclaredHost, [])).rejects.toThrow();
		}
		{
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(declaredHost);
			await runningPod(client, declaredHost);
			await expect(adapter.apply(undeclaredHost)).rejects.toThrow();
		}
		// A recorded Pod UID still pins the instance: a replaced Pod is refused as before.
		{
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({
				client,
				connectionPublicationProofKey: key,
			});
			await adapter.apply(declaredHost);
			const pod = await runningPod(client, declaredHost);
			const observed = await adapter.observe(declaredHost);
			await client.delete(pod);
			await client.create({
				...structuredClone(pod),
				metadata: {
					...pod.metadata,
					uid: "uid-replaced",
					resourceVersion: "9",
				},
			});
			await expect(
				adapter.apply(undeclaredHost, observed.resources),
			).rejects.toThrow();
		}
	});
});

describe("image-only Session layout", () => {
	it("projects a custom ACP Session without materializing its Owner Secret", () => {
		const custom = customAllocation();
		expect(() => sessionSandboxResourcesV1(custom)).toThrow();
		expect(
			sessionSandboxImageProjectionV1(custom).map((row) => [
				row.kind,
				row.image,
			]),
		).toEqual([["main", custom.imageDigest]]);
		expect(() => sessionSandboxResourcesV1(custom)).toThrow();
	});
	it("matches the real pure Pod renderer for ordinary and OAuth layouts without serializing private inputs", () => {
		for (const selected of [allocation, oauthAllocation()]) {
			const pod = sessionSandboxResourcesV1(selected)[5];
			const actual = [
				...(pod.spec?.containers ?? []),
				...(pod.spec?.initContainers ?? []),
			]
				.map((container) => [
					container.name,
					container.image,
					createHash("sha256")
						.update(
							JSON.stringify([
								container.command ?? null,
								container.args ?? null,
							]),
						)
						.digest("hex"),
				])
				.sort();
			const projection = sessionSandboxImageProjectionV1(selected);
			expect(
				projection
					.map((container) => [
						container.name,
						container.image,
						container.entrypointShapeHash,
					])
					.sort(),
			).toEqual(actual);
			expect(JSON.stringify(projection)).not.toContain(
				selected.runtime?.serviceToken,
			);
			expect(JSON.stringify(projection)).not.toMatch(
				/"env"|"data"|"configuration"/,
			);
		}
	});
	it("omits an empty snapshot shape and keeps a real snapshot init on its own policy image", () => {
		const selected = {
			...allocation,
			egress: {
				workspaceSnapshotEgress: [
					{
						destination: {
							namespace: "workload-test",
							podLabels: { app: "storage" },
						},
						port: 9000,
					},
				],
			},
		};
		const image = `registry.example.test/materializer@sha256:${"b".repeat(64)}`;
		const shape = {
			manifest: "",
			volumes: [],
			initContainers: [{ name: "snapshot-init", image }],
			containerMounts: new Map<string, never[]>(),
		};
		expect(
			sessionSandboxImageProjectionV1({
				...selected,
				workspaceSnapshotProjection: shape,
			}).map((row) => row.image),
		).toEqual([allocation.imageDigest]);
		shape.containerMounts.set("snapshot", []);
		expect(
			sessionSandboxImageProjectionV1({
				...selected,
				workspaceSnapshotProjection: shape,
			}).map((row) => row.image),
		).toEqual([allocation.imageDigest, image]);
	});
});

function oauthAllocation() {
	const profile = {
		schemaVersion: 1 as const,
		publicOrigin: "https://connection.example.test",
		mcpPath: "/mcp",
		consumerId: "session-consumer",
		audience: "mcp",
		egressProfile: { ref: "egress", revision: "r1" },
	};
	const fingerprint = connectionConsumerProfileFingerprintV1(profile);
	const source = { ref: "deployment", revision: "r1" };
	return {
		...allocation,
		connectionConsumerSnapshot: createRuntimeConnectionConsumerSnapshotV1(
			profile,
			{
				schemaVersion: 1,
				configFingerprint: fingerprint,
				egressEnforced: true,
				source,
			},
		),
		connectionInstallationRevision: '["oauth-supply","r1"]',
		connectionInstallationOAuthPublication: true,
		oauthProvisioning: {
			schemaVersion: 1 as const,
			agentId: allocation.agentId,
			sessionId: allocation.sessionId,
			sandboxId: allocation.sandboxId,
			sessionGeneration: allocation.generation,
			principal: { kind: "user" as const, id: allocation.principal.id },
			configuration: {
				schemaVersion: 1 as const,
				ref: "oauth",
				revision: "r1",
				clientId: "approved-client",
				issuer: "https://connection.example.test/",
				authorizationEndpoint:
					"https://connection.example.test/oauth/authorize",
				tokenEndpoint: "https://connection.example.test/oauth/token",
				revocationEndpoint: "https://connection.example.test/oauth/revoke",
				callbackUrl: "https://platform.example.test/connection/callback",
				runtimeOrigin: `https://${allocation.serviceName}.${allocation.namespace}.svc:3443/`,
				resource: "https://connection.example.test/mcp",
				scope: "mcp" as const,
				configFingerprint: fingerprint,
				source,
			},
			tlsSecretRef: {
				name: "approved-session-tls",
				certKey: "tls.crt",
				keyKey: "tls.key",
			},
			callbackAuthSecretRef: {
				name: "approved-callback-auth",
				key: "callback.auth",
			},
			apiSelector: { component: "platform-api" },
		},
	};
}

describe("Session Host OAuth provisioning", () => {
	it("passes the actual initializer JSON through the strict Host bootstrap consumer", async () => {
		const selected = oauthAllocation();
		const pod = sessionSandboxResourcesV1(selected)[5];
		const json = pod.spec?.initContainers
			?.find((c) => c.name === "runtime-oauth-provision")
			?.env?.find(
				(e) => e.name === "AGENT_INFRA_RUNTIME_OAUTH_PROVISIONING",
			)?.value;
		if (!json) throw Error("Missing initializer bundle");
		const tls = await runtimeTlsFixture({
			dnsNames: [`${selected.serviceName}.${selected.namespace}.svc`],
		});
		const root = await realpath(
			await mkdtemp(join(tmpdir(), "session-oauth-producer-")),
		);
		try {
			const source = join(root, "source");
			const memory = join(root, "memory");
			await mkdir(source, { mode: 0o700 });
			await mkdir(memory, { mode: 0o700 });
			await writeFile(join(source, "server.crt"), tls.cert, { mode: 0o440 });
			await writeFile(join(source, "server.key"), tls.key, { mode: 0o440 });
			await writeFile(
				join(source, "callback.auth"),
				"synthetic-callback-only-material",
				{ mode: 0o440 },
			);
			await provisionRuntimeOAuthFiles({
				dataDirectory: join(root, "runtime"),
				privateDirectory: memory,
				tlsSource: source,
				callbackSource: source,
				configurationBundle: JSON.parse(json),
			});
			expect(
				JSON.parse(
					await readFile(join(memory, "bootstrap", "binding.json"), "utf8"),
				),
			).toMatchObject({
				sessionId: selected.sessionId,
				sandboxId: selected.sandboxId,
				agentId: selected.agentId,
				sessionGeneration: selected.generation,
				principal: selected.principal,
			});
		} finally {
			await tls.cleanup();
			await rm(root, { recursive: true, force: true });
		}
	});
	it("projects binding lookup only with the approved descriptor and initializer-only credential reference", () => {
		const selected = oauthAllocation();
		const descriptor = {
			schemaVersion: 1 as const,
			registrationKey: "original-installation-key",
			clientName: "Platform installation",
			clientId: selected.oauthProvisioning.configuration.clientId,
			instanceId: "actual-device-instance",
			configurationFingerprint: runtimeOAuthConfigurationFingerprintV1(
				selected.oauthProvisioning.configuration,
			),
			serviceRef: "connection",
			contract: {
				ref: "actual-mcp-contract",
				revision: "r1",
				serverInfo: { name: "connection", version: "0.1.0" },
				tools: [
					{ name: "search_actions", succeededResultSchema: { type: "object" } },
				],
			},
		};
		const bindingRead = {
			descriptor,
			serviceAuthSecretRef: {
				name: "approved-registration-auth",
				key: "secret",
			},
		};
		const input = {
			...selected,
			oauthProvisioning: { ...selected.oauthProvisioning, bindingRead },
		};
		const pod = sessionSandboxResourcesV1(input).find(
			(r) => r.kind === "Pod",
		) as V1Pod;
		const init = pod.spec?.initContainers?.find(
			(c) => c.name === "runtime-oauth-provision",
		);
		expect(pod.spec?.containers[0]?.env).toContainEqual({
			name: "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_BINDING_READ",
			value: "ep1060-v1",
		});
		expect(init?.env).toContainEqual({
			name: "AGENT_INFRA_RUNTIME_OAUTH_REGISTRATION",
			value: JSON.stringify(descriptor),
		});
		expect(init?.volumeMounts).toContainEqual({
			name: "runtime-oauth-registration-source",
			mountPath: "/oauth-source-registration",
			readOnly: true,
		});
		expect(
			pod.spec?.containers.every(
				(c) =>
					!c.volumeMounts?.some(
						(m) => m.name === "runtime-oauth-registration-source",
					),
			),
		).toBe(true);
		expect(pod.spec?.volumes).toContainEqual({
			name: "runtime-oauth-registration-source",
			secret: {
				secretName: "approved-registration-auth",
				defaultMode: 0o440,
				optional: true,
				items: [{ key: "secret", path: "registration.auth" }],
			},
		});
		for (const change of [
			{ clientId: "another-client" },
			{ configurationFingerprint: "0".repeat(64) },
			{ token: "not-allowed" },
		])
			expect(
				sessionSandboxResourcesV1({
					...input,
					oauthProvisioning: {
						...input.oauthProvisioning,
						bindingRead: {
							...bindingRead,
							descriptor: { ...descriptor, ...change },
						},
					},
				})[5].spec?.initContainers?.some(
					(c) => c.name === "runtime-oauth-provision",
				) ?? false,
			).toBe(false);
	});
	it("projects a non-root initializer, private memory files and narrow OAuth ingress", () => {
		const selected = oauthAllocation();
		const resources = sessionSandboxResourcesV1(selected);
		const pod = resources.find((r) => r.kind === "Pod") as V1Pod;
		const init = pod.spec?.initContainers?.find(
			(c) => c.name === "runtime-oauth-provision",
		);
		expect(init).toBeDefined();
		expect(pod.spec?.containers[0]?.ports).toContainEqual({
			name: "oauth",
			containerPort: 3443,
			protocol: "TCP",
		});
		expect(init?.securityContext?.allowPrivilegeEscalation).toBe(false);
		expect(init?.args?.[0]).toContain("ulimit -H -c 0");
		expect(init?.args?.[0]).toContain("--disable-sigusr1");
		expect(
			pod.spec?.volumes?.find((v) => v.name === "runtime-oauth-private")
				?.emptyDir?.medium,
		).toBe("Memory");
		expect(pod.spec?.containers[0]?.env).toContainEqual({
			name: "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_FILE",
			value:
				"/workspace/runtime/codex-driver.json.native/conversations/standard-mcp-oauth/bootstrap/configuration.json",
		});
		for (const name of [
			"runtime-oauth-tls-source",
			"runtime-oauth-callback-source",
		])
			expect(
				pod.spec?.containers.every(
					(c) => !c.volumeMounts?.some((m) => m.name === name),
				),
			).toBe(true);
		const service = resources.find((r) => r.kind === "Service") as V1Service;
		expect(service.spec?.ports).toContainEqual({
			name: "oauth",
			port: 3443,
			targetPort: 3443,
		});
		const network = resources.find(
			(r) => r.kind === "NetworkPolicy",
		) as V1NetworkPolicy;
		expect(network.spec?.ingress).toContainEqual({
			_from: [
				{
					podSelector: { matchLabels: selected.oauthProvisioning.apiSelector },
				},
			],
			ports: [{ protocol: "TCP", port: 3443 }],
		});
		expect(network.spec?.ingress?.[0]?.ports).toEqual([
			{ protocol: "TCP", port: allocation.containerPort },
		]);
	});
	it("never mounts OAuth source or private volumes into the native Session executor", () => {
		const selected = oauthAllocation();
		if (!selected.runtime) throw Error("Missing runtime");
		const binding = createCodexSessionExecutorBindingV1({
			namespace: selected.namespace,
			podName: selected.podName,
			agentId: selected.agentId,
			conversationId: selected.sessionId,
			sessionGeneration: selected.generation,
			sandboxId: selected.sandboxId,
			resourceFence: selected.resourceFence,
			imageDigest: selected.imageDigest,
		});
		const resources = sessionSandboxResourcesV1({
			...selected,
			codexSessionExecutor: {
				resources: {
					requests: { cpu: "100m", memory: "64Mi" },
					limits: { cpu: "500m", memory: "256Mi" },
				},
			},
			runtime: {
				...selected.runtime,
				codexContainerBoundaryEnabled: false,
				codexContainerBoundaryAttestation: undefined,
				sessionExecutor: {
					binding,
					attestation: codexSessionExecutorAttestationV1(
						binding,
						selected.runtime.serviceToken,
					),
				},
			},
		});
		const executor = resources[5].spec?.containers.find(
			(c) => c.name === "codex-session-executor",
		);
		expect(executor).toBeDefined();
		expect(
			executor?.volumeMounts?.some((v) => v.name.startsWith("runtime-oauth-")),
		).toBe(false);
		expect(executor?.env?.some((e) => e.name.includes("OAUTH"))).toBe(false);
	});
	it("observes provisioning drift while retaining original control and cleanup", async () => {
		const selected = { ...oauthAllocation(), runtime: sdkCodexRuntime };
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(selected);
		const pod = await client.read<V1Pod>("Pod", selected.podName);
		if (!pod) throw Error("Missing Pod");
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const original = await adapter.observe(selected);
		expect(original.status).toBe("ready");
		const source = pod.spec?.volumes?.find(
			(v) => v.name === "runtime-oauth-tls-source",
		);
		if (!source?.secret) throw Error("Missing source");
		source.secret.secretName = "another-tls";
		expect((await adapter.observe(selected)).status).toBe("unknown");
		expect(
			(await adapter.observe(selected, original.resources, "control")).status,
		).toBe("observed");
	});
	it("keeps provisioning off for unclaimed reserves", () => {
		const selected = oauthAllocation();
		const { principal: _principal, channelId: _channel, ...reserve } = selected;
		expect(() =>
			sessionSandboxResourcesV1(
				reserve as unknown as PvcSessionSandboxAllocation,
			),
		).toThrow();
	});
	it.each([
		"principal",
		"Agent",
		"origin",
		"supply",
		"PAT",
		"malformed snapshot",
	])(
		"keeps ordinary work while disabling mismatched %s provisioning",
		(field) => {
			const selected = oauthAllocation();
			if (field === "malformed snapshot")
				selected.connectionConsumerSnapshot = "{";
			if (field === "principal")
				selected.oauthProvisioning.principal.id = "another-user";
			if (field === "Agent")
				selected.oauthProvisioning.agentId = "another-agent";
			if (field === "origin")
				selected.oauthProvisioning.configuration.runtimeOrigin =
					"https://another-sandbox.workload-test.svc:3443/";
			if (field === "supply")
				selected.connectionInstallationRevision =
					undefined as unknown as string;
			if (field === "PAT")
				Object.assign(selected.oauthProvisioning.configuration, {
					patBinding: {
						consumerId: "session-consumer",
						bindingEndpoint:
							"https://connection.example.test/api/v1/connection/pat-bindings",
					},
				});
			if (field === "supply" || field === "malformed snapshot") {
				// Existing Consumer/supply admission remains independent of OAuth bootstrap.
				expect(() => sessionSandboxResourcesV1(selected)).toThrow();
				return;
			}
			const pod = sessionSandboxResourcesV1(selected)[5];
			expect(
				pod.spec?.initContainers?.some(
					(c) => c.name === "runtime-oauth-provision",
				) ?? false,
			).toBe(false);
			expect(
				pod.spec?.containers[0]?.env?.some(
					(e) => e.name === "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_FILE",
				) ?? false,
			).toBe(false);
		},
	);
});

describe("Sandbox identity for resources created before the managed label (#2691)", () => {
	const managedLabel = "agent-infra.agora.io/managed";
	const object = (labels: Record<string, string>) => ({
		metadata: {
			labels,
			annotations: { ...sessionSandboxIdentityAnnotationsV1(allocation) },
		},
	});
	const { [managedLabel]: _marker, ...legacy } =
		sessionSandboxLabelsV1(allocation);

	it("accepts the current labels and a legacy object without the marker", () => {
		expect(
			hasSessionSandboxIdentityV1(
				object({ ...sessionSandboxLabelsV1(allocation) }),
				allocation,
			),
		).toBe(true);
		expect(hasSessionSandboxIdentityV1(object(legacy), allocation)).toBe(true);
		expect(
			sessionSandboxSelectorMatchesV1(
				legacy,
				sessionSandboxLabelsV1(allocation),
			),
		).toBe(true);
	});

	it("rejects a foreign marker value, a missing identity label or an extra selector key", () => {
		expect(
			hasSessionSandboxIdentityV1(
				object({ ...legacy, [managedLabel]: "someone-else" }),
				allocation,
			),
		).toBe(false);
		const { "agent-infra.agora.io/generation": _generation, ...partial } =
			legacy;
		expect(hasSessionSandboxIdentityV1(object(partial), allocation)).toBe(
			false,
		);
		expect(
			sessionSandboxSelectorMatchesV1(
				{ ...legacy, extra: "x" },
				sessionSandboxLabelsV1(allocation),
			),
		).toBe(false);
		expect(
			sessionSandboxLabelsMatchV1(
				{ ...legacy, [managedLabel]: "someone-else" },
				sessionSandboxLabelsV1(allocation),
			),
		).toBe(false);
		// 没有 selector 的 Service 不能当作升级前的 Sandbox 路由，即使期望里只剩 managed 一个键。
		expect(
			sessionSandboxSelectorMatchesV1(undefined, {
				[managedLabel]: "session-sandbox-v1",
			}),
		).toBe(false);
		expect(
			sessionSandboxSelectorMatchesV1(
				undefined,
				sessionSandboxLabelsV1(allocation),
			),
		).toBe(false);
	});
});

function customAllocation(): PvcSessionSandboxAllocation {
	return {
		...allocation,
		runtime: {
			driver: "acp",
			modelConfiguration: "",
			workerId: "worker-a",
			grantKeyId: "grant-a",
			grantPublicKey: sessionSandboxRuntimeInputFixture({
				agentId: "agent-a",
				namespace: "workload-test",
				sandboxId: "sandbox-a",
			}).grantPublicKey,
			grantIssuer: "issuer-a",
			serviceToken: sessionSandboxRuntimeInputFixture({
				agentId: "agent-a",
				namespace: "workload-test",
				sandboxId: "sandbox-a",
			}).serviceToken,
			custom: {
				secretRefs: [
					{
						schemaVersion: 1,
						ownerType: "agent-owner",
						ownerId: "actor-a",
						agentId: "agent-a",
						secretId: "owner-secret",
						secretVersion: 1,
						configRevision: 1,
						algorithmVersion: "aes-256-gcm:v1",
						wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
						wrappingKeyVersion: "key-a",
						name: "owner-secret-k8s",
					},
				],
			},
		},
	};
}

it("materializes custom Owner Secret values only into the Session Secret", () => {
	const custom = customAllocation();
	bindSessionSandboxCustomSecretMaterializationV1(custom, {
		data: { MODEL_API_KEY: "redacted-test-value" },
		environmentNames: ["MODEL_API_KEY"],
	});
	const resources = sessionSandboxResourcesV1(custom);
	const secret = resources.find(
		(resource) => resource.kind === "Secret",
	) as V1Secret;
	const pod = resources.find((resource) => resource.kind === "Pod") as V1Pod;
	expect(
		pod.spec?.containers[0]?.env?.find(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
		),
	).toEqual({ name: "AGENT_INFRA_RUNTIME_DRIVER", value: "acp" });
	expect(
		pod.spec?.containers[0]?.env?.some(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
		),
	).toBe(false);
	expect(pod.spec?.containers[0]?.env).toContainEqual({
		name: "AGENT_INFRA_RUNTIME_PROVIDER_EVIDENCE",
		value: "",
	});
	expect(secret.data?.MODEL_API_KEY).toBe(
		Buffer.from("redacted-test-value").toString("base64"),
	);
	expect(
		pod.spec?.containers[0]?.env?.find(
			(entry) => entry.name === "MODEL_API_KEY",
		),
	).toMatchObject({
		valueFrom: {
			secretKeyRef: { name: custom.secretName, key: "MODEL_API_KEY" },
		},
	});
	expect(JSON.stringify(pod)).not.toContain("redacted-test-value");
});

async function retainedCustomPVCFixture(sourceStatus: "ready" | "stopped") {
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	const source = customAllocation();
	const materialization = {
		data: { MODEL_API_KEY: "synthetic-resume-secret" },
		environmentNames: ["MODEL_API_KEY"],
	};
	bindSessionSandboxCustomSecretMaterializationV1(source, materialization);
	await adapter.apply(source);
	const observed = await adapter.observe(source);
	const progress = new Map<string, SessionSandboxDeletionProgressV1>();
	const target = { ...source, resourceFence: source.resourceFence + 1 };
	const receipt = await adapter.cleanup(source, observed.resources, {
		sourceGeneration: source.generation,
		sourceResourceFence: source.resourceFence,
		targetGeneration: target.generation,
		targetResourceFence: target.resourceFence,
		managementFence: 1,
		async recordDeletionProgress(value) {
			progress.set(value.resource.kind, value);
			return "committed";
		},
	});
	const pvc = receipt.retainedPVC;
	if (!pvc) throw new Error("Expected retained PVC");
	bindSessionSandboxCustomSecretMaterializationV1(target, materialization);
	const lifecycle: SessionSandboxLifecycleV1 = {
		schemaVersion: 1,
		reason: "idle_reclaim",
		resumeRequested: true,
		authority: {
			kind: "management",
			applicationId: "application-a",
			managementRevision: 1,
			managementFence: 1,
			workloadRevision: 1,
			targetDesiredState: "running",
		},
		source: {
			sandbox: {
				schemaVersion: 1,
				agentId: source.agentId,
				sessionId: source.sessionId,
				sandboxId: source.sandboxId,
				principal: source.principal,
				channelId: source.channelId,
				generation: source.generation,
				resourceName: source.resourceName,
				workspaceScope: source.workspaceScope,
			},
			resourceFence: source.resourceFence,
			policy: {
				namespace: source.namespace,
				resourceConfigurationHash: "policy",
				configurationRevision: 1,
				workloadRevision: 1,
				managementFence: 1,
				imageDigest: `sha256:${"a".repeat(64)}`,
			},
			observation: {
				status: sourceStatus,
				resources: sourceStatus === "ready" ? observed.resources : [pvc],
			},
		},
		stopReceipt: {
			...receipt,
			removed: sourceStatus === "ready" ? receipt.removed : [],
		},
		deletionProgress: sourceStatus === "ready" ? [...progress.values()] : [],
		preparation: {
			generation: target.generation,
			resourceFence: target.resourceFence,
		},
	};
	return { client, adapter, source, target, lifecycle, pvc };
}

describe("custom retained PVC rebind (#3305)", () => {
	it.each(["ready", "stopped"] as const)(
		"resumes a %s source without rendering credentials for its copied allocation",
		async (sourceStatus) => {
			const { client, adapter, target, lifecycle, pvc } =
				await retainedCustomPVCFixture(sourceStatus);
			await expect(
				adapter.prepareRetainedPVC(target, lifecycle, [pvc]),
			).resolves.toBeUndefined();
			const retained = await client.read("PersistentVolumeClaim", pvc.name);
			if (!retained) throw new Error("Expected retained PVC");
			expect(retained?.metadata).toMatchObject({
				uid: pvc.uid,
				resourceVersion: pvc.resourceVersion,
				annotations: {
					"agent-infra.agora.io/fence": String(target.resourceFence),
				},
			});
			expect(hasSessionSandboxIdentityV1(retained, target)).toBe(true);
			expect(JSON.stringify(lifecycle)).not.toContain(
				"synthetic-resume-secret",
			);
			expect(JSON.stringify(retained)).not.toContain("synthetic-resume-secret");
			// Rebinding a PVC must not make Secret material transferable to another object.
			expect(() => sessionSandboxResourcesV1({ ...target })).toThrow();
			await adapter.apply(target);
			expect(
				(await client.read("PersistentVolumeClaim", pvc.name))?.metadata?.uid,
			).toBe(pvc.uid);
		},
	);

	it("rejects a replaced retained PVC before rebinding it", async () => {
		const { client, adapter, target, lifecycle, pvc } =
			await retainedCustomPVCFixture("ready");
		const retained = await client.read("PersistentVolumeClaim", pvc.name);
		if (!retained?.metadata) throw new Error("Expected retained PVC");
		retained.metadata.uid = "unrelated-pvc";
		await expect(
			adapter.prepareRetainedPVC(target, lifecycle, [pvc]),
		).rejects.toMatchObject({ code: "conflict" });
		expect(retained.metadata.annotations?.["agent-infra.agora.io/fence"]).toBe(
			String(target.resourceFence - 1),
		);
	});
});

describe("session sandbox workload adapter", () => {
	it("accepts the API server omitting an empty env value and rejects a changed value", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		const evidence = pod?.spec?.containers[0]?.env?.find(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_PROVIDER_EVIDENCE",
		);
		if (!evidence) throw new Error("expected provider evidence environment");
		expect(evidence.value).toBe("");
		delete evidence.value;
		await expect(adapter.apply(allocation)).resolves.toMatchObject({
			sandboxId: allocation.sandboxId,
		});
		evidence.value = "unexpected";
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("accepts a deployment tightening immutable image pulls without accepting other Pod drift", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		if (!pod?.spec?.containers[0]) throw new Error("missing Pod");
		pod.spec.containers[0].imagePullPolicy = "Never";
		await expect(adapter.apply(allocation)).resolves.toMatchObject({
			sandboxId: allocation.sandboxId,
		});
		pod.spec.containers[0].image = `registry.example.test/foreign@sha256:${"b".repeat(64)}`;
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("projects a complete approved file on the real Session Pod and rejects drift without changing cleanup authority", async () => {
		const profile = {
			schemaVersion: 1 as const,
			publicOrigin: "https://connection.example.test",
			mcpPath: "/mcp",
			consumerId: "platform-consumer",
			audience: "connection-resource",
			egressProfile: { ref: "approved-egress", revision: "r1" },
		};
		const snapshot = createRuntimeConnectionConsumerSnapshotV1(profile, {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "approved-deployment", revision: "r1" },
		});
		const installationRevision = JSON.stringify([
			"private-session-supply",
			"r7",
		]);
		const selected = {
			...allocation,
			connectionConsumerSnapshot: snapshot,
			connectionInstallationRevision: installationRevision,
			connectionInstallationOAuthPublication: true,
		};
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(selected);
		const pod = await client.read<V1Pod>("Pod", selected.podName);
		if (!pod?.spec || !pod.metadata) throw new Error("Missing fixture Pod");
		expect(
			pod.metadata.annotations?.[runtimeConnectionConsumerAnnotation],
		).toBe(snapshot);
		expect(pod.spec.containers[0]?.env).toContainEqual({
			name: runtimeConnectionConsumerFileEnvironment,
			value: "/var/run/agent-infra/connection-consumer/snapshot.json",
		});
		expect(
			pod.spec.containers[0]?.volumeMounts?.find(
				(item) => item.name === "connection-consumer",
			)?.readOnly,
		).toBe(true);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		expect((await adapter.observe(selected)).status).toBe("ready");
		const installation = pod.spec.containers[0]?.env?.find(
			(entry) =>
				entry.name === runtimeConnectionInstallationRevisionEnvironment,
		);
		if (!installation) throw new Error("Missing installation selector");
		expect(installation.value).toBe(installationRevision);
		expect(pod.spec.containers[0]?.env).toContainEqual({
			name: runtimeConnectionOAuthPublicationEnvironment,
			value: "true",
		});
		for (const changed of [
			["other-supply", "r7"],
			["private-session-supply", "r8"],
		]) {
			installation.value = JSON.stringify(changed);
			expect((await adapter.observe(selected)).status).toBe("unknown");
			await expect(adapter.apply(selected)).rejects.toThrow();
		}
		installation.value = installationRevision;
		const updatedApproval = {
			schemaVersion: 1,
			configFingerprint: connectionConsumerProfileFingerprintV1(profile),
			egressEnforced: true,
			source: { ref: "approved-deployment", revision: "r2" },
		};
		const updatedSnapshot = createRuntimeConnectionConsumerSnapshotV1(
			profile,
			updatedApproval,
		);
		pod.metadata.annotations = {
			...pod.metadata.annotations,
			[runtimeConnectionConsumerAnnotation]: updatedSnapshot ?? "",
		};
		// Downward API may update the file, but it cannot change the old process's
		// immutable PodSpec revision or captured Host snapshot.
		expect(
			(
				await adapter.observe({
					...selected,
					connectionConsumerSnapshot: updatedSnapshot,
				})
			).status,
		).toBe("unknown");
		pod.metadata.annotations = {
			...pod.metadata.annotations,
			[runtimeConnectionConsumerAnnotation]: "{}",
		};
		expect((await adapter.observe(selected)).status).toBe("unknown");
		await expect(adapter.apply(selected)).rejects.toThrow();
		const previous = (await adapter.observe(selected)).resources;
		const unavailable = {
			...selected,
			connectionConsumerSnapshot: null,
			connectionInstallationRevision: null,
			env: {
				...selected.env,
				[runtimeConnectionConsumerFileEnvironment]: "/invalid-current-config",
				[runtimeConnectionInstallationRevisionEnvironment]: '["caller","r9"]',
			},
		};
		const controlObservation = await adapter.observe(
			unavailable,
			previous,
			"control",
		);
		expect(controlObservation.status).toBe("observed");
		expect(controlObservation.resources).toHaveLength(6);
		await adapter.cleanup(unavailable, previous, {
			recordDeletionProgress: async () => "committed",
		});
		expect(await client.read("Pod", selected.podName)).toBeNull();
	});
	it("refuses to apply a running allocation without runtime before any write (#2885)", async () => {
		// 只有排空（stopped）允许 runtime 为 null；运行中缺 runtime 会建出缺 Secret / env 的 Pod。
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await expect(
			adapter.apply({ ...allocation, desiredState: "running", runtime: null }),
		).rejects.toThrow();
		expect(await client.read("Pod", allocation.podName)).toBeNull();
		expect(await client.read("Secret", allocation.secretName)).toBeNull();
		// 排空中的旧 payload：只用于按名称与标签删除，Secret 不带数据。
		const secret = sessionSandboxResourcesV1({
			...allocation,
			desiredState: "stopped",
			runtime: null,
		}).find((resource) => resource.kind === "Secret") as
			| { data?: unknown }
			| undefined;
		expect(secret).toBeDefined();
		expect(secret?.data).toBeUndefined();
	});
	it("rejects a Session env file override before Pod creation", () => {
		expect(() =>
			sessionSandboxResourcesV1({
				...allocation,
				env: { [runtimeConnectionConsumerFileEnvironment]: "/caller" },
			}),
		).toThrow();
	});
	it("rejects caller Session installation selection and invalid source before rendering", () => {
		for (const input of [
			{
				...allocation,
				env: {
					[runtimeConnectionInstallationRevisionEnvironment]: '["caller","r1"]',
				},
			},
			{ ...allocation, connectionInstallationRevision: null },
			{ ...allocation, connectionInstallationRevision: '["unapproved","r1"]' },
		])
			expect(() => sessionSandboxResourcesV1(input)).toThrow();
	});
	it.each([undefined, "registry-pull"])(
		"enforces deployment pull policy %s without exposing the credential to the Session",
		async (imagePullSecretName) => {
			const selected = { ...allocation, imagePullSecretName };
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(selected);
			const pod = await client.read<V1Pod>("Pod", selected.podName);
			if (!pod?.spec) throw new Error("missing Pod");
			const expected = imagePullSecretName
				? [{ name: imagePullSecretName }]
				: [];
			expect(pod.spec.imagePullSecrets ?? []).toEqual(expected);
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			expect((await adapter.observe(selected)).status).toBe("ready");
			expect(
				JSON.stringify([
					pod.spec.containers,
					pod.spec.volumes,
					await client.read("ServiceAccount", selected.serviceAccountName),
					await client.read("Secret", selected.secretName),
				]),
			).not.toContain("registry-pull");
			for (const changed of [
				[],
				[{ name: "foreign-pull" }],
				[{ name: "registry-pull" }, { name: "registry-pull" }],
			]) {
				if (JSON.stringify(changed) === JSON.stringify(expected)) continue;
				pod.spec.imagePullSecrets = changed;
				expect((await adapter.observe(selected)).status).toBe("unknown");
				await expect(adapter.apply(selected)).rejects.toThrow();
			}
		},
	);

	it.each(["", "other/secret", "UPPER", "x".repeat(254)])(
		"rejects invalid Session pull secret %s before writing resources",
		async (imagePullSecretName) => {
			const client = api();
			const selected = { ...allocation, imagePullSecretName };
			await expect(
				createSessionSandboxWorkloadAdapterV1({ client }).apply(selected),
			).rejects.toThrow();
			expect(client.resources.size).toBe(0);
		},
	);

	it("renders one Pod, Service, SA, retained PVC, isolated NetworkPolicy and own Secret with allocation fence", () => {
		const resources = sessionSandboxResourcesV1(allocation);
		expect(resources.map((resource) => resource.kind)).toEqual([
			"ServiceAccount",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"Service",
			"Secret",
			"Pod",
		]);
		for (const resource of resources) {
			expect(resource.metadata?.labels).toEqual(
				sessionSandboxLabelsV1(allocation),
			);
			expect(resource.metadata?.annotations).toMatchObject({
				"agent-infra.agora.io/agent-id": "agent-a",
				"agent-infra.agora.io/session-id": "session-a",
			});
			expect(
				resource.metadata?.annotations?.["agent-infra.agora.io/fence"],
			).toBe("9");
		}
		const pvc = resources[1];
		expect(pvc.spec?.accessModes).toEqual(["ReadWriteOnce"]);
		expect(resources[2].spec?.ingress).toMatchObject([
			{ ports: [{ port: 8080 }] },
		]);
		expect(resources[2].spec?.egress).toEqual([]);
	});

	it("converges independent resources concurrently and creates the Pod in the second wave", async () => {
		const client = api();
		const read = client.read.bind(client);
		const create = client.create.bind(client);
		let active = 0;
		let maximum = 0;
		const creates: string[] = [];
		const delay = () => new Promise((resolve) => setTimeout(resolve, 5));
		client.read = async (kind, name) => {
			active++;
			maximum = Math.max(maximum, active);
			try {
				await delay();
				return await read(kind, name);
			} finally {
				active--;
			}
		};
		client.create = async (object) => {
			creates.push(object.kind ?? "");
			await delay();
			return create(object);
		};
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });

		await adapter.apply(allocation);
		expect(maximum).toBeGreaterThan(1);
		const podCreate = creates.indexOf("Pod");
		expect(podCreate).toBeGreaterThan(-1);
		for (const kind of [
			"ServiceAccount",
			"PersistentVolumeClaim",
			"NetworkPolicy",
			"Service",
			"Secret",
		])
			expect(creates.indexOf(kind)).toBeLessThan(podCreate);

		maximum = 0;
		await adapter.observe(allocation);
		expect(maximum).toBeGreaterThan(1);
	});

	it("settles every parallel convergence before surfacing a failure", async () => {
		const client = api();
		const read = client.read.bind(client);
		const create = client.create.bind(client);
		const delay = () => new Promise((resolve) => setTimeout(resolve, 20));
		let active = 0;
		client.read = async (kind, name) => {
			active++;
			try {
				await delay();
				return await read(kind, name);
			} finally {
				active--;
			}
		};
		client.create = async (object) => {
			if (object.kind === "ServiceAccount") throw new Error("boom");
			return create(object);
		};
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });

		await expect(adapter.apply(allocation)).rejects.toThrow("boom");
		expect(active).toBe(0);
	});

	it("applies the same deployment-approved egress as the Agent Workload (#1445)", async () => {
		const egress = {
			dnsEgress: [
				{ namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
			],
			modelEgress: [{ destination: { cidr: "8.8.8.0/24" }, port: 443 }],
			connectionEgress: [
				{
					destination: {
						namespace: "connection",
						podLabels: { "app.kubernetes.io/name": "connection-api" },
					},
					port: 3002,
				},
			],
		};
		const approved = { ...allocation, egress };
		const [, , policy] = sessionSandboxResourcesV1(approved);
		expect(policy.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(policy.spec?.egress).toEqual(workloadEgressRulesV1(egress));
		expect(policy.spec?.ingress).toEqual([
			{
				_from: [{ podSelector: { matchLabels: { component: "dispatcher" } } }],
				ports: [{ protocol: "TCP", port: 8080 }],
			},
		]);
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(approved);
		const live = await client.read<V1NetworkPolicy>(
			"NetworkPolicy",
			approved.networkPolicyName,
		);
		expect(live?.spec?.egress).toEqual(workloadEgressRulesV1(egress));
		// The same live object no longer matches an allocation without approval.
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
	});
	it("adds snapshot storage egress only with a trusted snapshot projection", async () => {
		const workspaceSnapshotEgress = [
			{
				destination: {
					namespace: "agent-infra-d-ac-1107",
					podLabels: { app: "d-snapshot-storage" },
				},
				port: 9000,
			},
		] as const;
		const projection = projectWorkspaceSnapshotMaterializerV1(
			[
				{
					snapshotId: "snapshot-a",
					name: "repo",
					digest: `sha256:${"a".repeat(64)}`,
					sizeBytes: 128,
					objectRef: "object-a",
					signedUrl: "https://objects.example.test/archive",
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
			],
			{
				imageDigest: `registry.example.test/worker@sha256:${"b".repeat(64)}`,
				allowedOrigins: ["https://objects.example.test"],
				cacheSizeLimit: "2Gi",
				credentialSecretName: "snapshot-credentials",
				resources: {
					requests: { cpu: "100m", memory: "128Mi" },
					limits: { cpu: "1", memory: "512Mi" },
				},
			},
		);
		const selected = {
			...allocation,
			workspaceSnapshotProjection: projection,
			egress: { workspaceSnapshotEgress },
		};
		const [, , policy] = sessionSandboxResourcesV1(selected);
		expect(policy.spec?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(policy.spec?.egress).toEqual(
			workloadEgressRulesV1({ workspaceSnapshotEgress }),
		);
		const noProjection = { ...allocation, egress: { workspaceSnapshotEgress } };
		expect(() => sessionSandboxResourcesV1(noProjection)).toThrow();
	});

	it.each([
		["unknown policy field", { ...allocation, egress: { anyEgress: [] } }],
		[
			"arbitrary CIDR destination",
			{
				...allocation,
				egress: {
					modelEgress: [{ destination: { ip: "0.0.0.0/0" }, port: 443 }],
				},
			},
		],
		[
			"reserved CIDR destination",
			{
				...allocation,
				egress: {
					modelEgress: [{ destination: { cidr: "4000::/48" }, port: 443 }],
				},
			},
		],
		[
			"CIDR without port",
			{
				...allocation,
				egress: {
					modelEgress: [{ destination: { cidr: "8.8.8.0/24" } } as never],
				},
			},
		],
		[
			"missing port",
			{
				...allocation,
				egress: { modelEgress: [{ destination: { ip: "203.0.113.10" } }] },
			},
		],
		["missing egress", { ...allocation, egress: undefined }],
	])("rejects %s before any resource write", async (_name, invalid) => {
		const client = api();
		let writes = 0;
		const adapter = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async create(object) {
					writes++;
					return client.create(object);
				},
			},
		});
		await expect(
			adapter.apply(invalid as unknown as PvcSessionSandboxAllocation),
		).rejects.toMatchObject({ code: "policy" });
		expect(writes).toBe(0);
	});

	it.each(["added", "removed", "changed"] as const)(
		"fails closed when live Session egress is %s",
		async (mutation) => {
			const egress = {
				modelEgress: [{ destination: { ip: "203.0.113.10" }, port: 443 }],
			};
			const approved = { ...allocation, egress };
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(approved);
			const pod = await client.read<V1Pod>("Pod", approved.podName);
			if (!pod) throw new Error("Missing Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			const before = await adapter.observe(approved);
			expect(before.status).toBe("ready");
			const live = await client.read<V1NetworkPolicy>(
				"NetworkPolicy",
				approved.networkPolicyName,
			);
			if (!live?.spec) throw new Error("Missing NetworkPolicy");
			const rules = live.spec.egress ?? [];
			live.spec.egress =
				mutation === "added"
					? [...rules, { to: [{ ipBlock: { cidr: "198.51.100.7/32" } }] }]
					: mutation === "removed"
						? []
						: [
								{
									to: [{ ipBlock: { cidr: "198.51.100.7/32" } }],
									ports: [{ protocol: "TCP", port: 443 }],
								},
							];
			let writes = 0;
			const guarded = createSessionSandboxWorkloadAdapterV1({
				client: {
					...client,
					async replace(object) {
						writes++;
						return client.replace(object);
					},
					async create(object) {
						writes++;
						return client.create(object);
					},
				},
			});
			expect((await guarded.observe(approved, before.resources)).status).toBe(
				"unknown",
			);
			await expect(
				guarded.apply(approved, before.resources),
			).rejects.toMatchObject({ code: "conflict" });
			expect(writes).toBe(0);
		},
	);

	it("bounds selector labels for real platform Agent IDs (#1461)", () => {
		const agentId = `agent_${"a9".repeat(32)}`;
		const sandboxId = "d45cdac5-4766-40f7-976b-bac05dd9c1db";
		const real = {
			...allocation,
			agentId,
			sessionId: "d02d3ce7-0276-4f8b-8e83-64cd53b7533a",
			sandboxId,
			resourceName: `sandbox-${sandboxId}`,
			workspaceScope: sandboxId,
			podName: `sandbox-${sandboxId}`,
			serviceName: `sandbox-${sandboxId}`,
			serviceAccountName: `sandbox-${sandboxId}`,
			pvcName: `sandbox-${sandboxId}`,
			networkPolicyName: `sandbox-${sandboxId}`,
			secretName: `sandbox-${sandboxId}`,
			runtime: sessionSandboxRuntimeInputFixture({
				agentId,
				namespace: allocation.namespace,
				sandboxId,
			}),
		};
		expect(agentId).toHaveLength(70);
		const kubernetesLabelValue =
			/^(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/;
		for (const resource of sessionSandboxResourcesV1(real)) {
			const selectors = [
				resource.metadata?.labels ?? {},
				(resource as V1Service).spec?.selector ?? {},
				(resource as V1NetworkPolicy).spec?.podSelector?.matchLabels ?? {},
			];
			for (const selector of selectors)
				for (const value of Object.values(selector))
					expect(value).toMatch(kubernetesLabelValue);
			expect(resource.metadata?.labels).toEqual({
				"agent-infra.agora.io/managed": "session-sandbox-v1",
				"agent-infra.agora.io/agent-ref": workloadResourceNameV1(agentId),
				"agent-infra.agora.io/session-ref": expect.stringMatching(
					/^session-[a-f0-9]{32}$/,
				),
				"agent-infra.agora.io/sandbox-id": sandboxId,
				"agent-infra.agora.io/generation": "3",
			});
			expect(resource.metadata?.annotations).toMatchObject({
				"agent-infra.agora.io/agent-id": agentId,
				"agent-infra.agora.io/session-id": real.sessionId,
			});
		}
	});

	it("is never selected by the Agent-level Workload selectors", () => {
		const [, , , , , pod] = sessionSandboxResourcesV1(allocation);
		const podLabels = pod.metadata?.labels ?? {};
		const agentSelector = {
			"agent-infra.agora.io/agent": workloadResourceNameV1(allocation.agentId),
		};
		expect(
			Object.entries(agentSelector).every(
				([key, value]) => podLabels[key] === value,
			),
		).toBe(false);
		expect(Object.hasOwn(podLabels, "agent-infra.agora.io/agent")).toBe(false);
	});

	it.each(["agent-infra.agora.io/agent-id", "agent-infra.agora.io/session-id"])(
		"treats a same-label resource with a different exact %s as foreign",
		async (annotation) => {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(allocation);
			const service = await client.read<V1Service>(
				"Service",
				allocation.serviceName,
			);
			if (!service?.metadata?.annotations) throw new Error("Missing Service");
			service.metadata.annotations[annotation] = "colliding-identity";
			await expect(adapter.apply(allocation)).rejects.toMatchObject({
				code: "conflict",
			});
			await expect(adapter.observe(allocation)).resolves.toMatchObject({
				status: "unknown",
			});
		},
	);

	it("keeps two Session allocations fully disjoint under one Agent", () => {
		const second: PvcSessionSandboxAllocation = {
			...allocation,
			sessionId: "session-b",
			sandboxId: "sandbox-b",
			principal: { kind: "user", id: "actor-b" },
			channelId: "api",
			resourceName: "sandbox-sandbox-b",
			workspaceScope: "sandbox-b",
			generation: 1,
			resourceFence: 12,
			podName: "sandbox-sandbox-b",
			serviceName: "sandbox-sandbox-b",
			serviceAccountName: "sandbox-sandbox-b",
			pvcName: "sandbox-sandbox-b",
			networkPolicyName: "sandbox-sandbox-b",
			secretName: "sandbox-sandbox-b",
			env: { SESSION_ID: "session-b" },
			runtime: sessionSandboxRuntimeInputFixture({
				agentId: allocation.agentId,
				namespace: allocation.namespace,
				sandboxId: "sandbox-b",
			}),
		};
		const firstResources = sessionSandboxResourcesV1(allocation);
		const secondResources = sessionSandboxResourcesV1(second);
		const firstNames = new Set(
			firstResources.map(
				(resource) => `${resource.kind}/${resource.metadata?.name}`,
			),
		);
		const secondNames = new Set(
			secondResources.map(
				(resource) => `${resource.kind}/${resource.metadata?.name}`,
			),
		);
		expect([...firstNames].filter((name) => secondNames.has(name))).toEqual([]);
		expect(firstResources[1].spec?.volumeMode).toBeUndefined();
		// Each Sandbox gets its own derived token; neither is the deployment token.
		expect(firstResources[4].data?.token).not.toBe(
			secondResources[4].data?.token,
		);
		for (const secret of [firstResources[4], secondResources[4]])
			expect(
				Buffer.from(secret.data?.token ?? "", "base64").toString(),
			).not.toBe(sessionSandboxDeploymentTokenFixture);
		expect(firstResources[5].spec?.containers[0]?.workingDir).toBeUndefined();
		expect(firstResources[2].spec?.podSelector).toEqual({
			matchLabels: firstResources[5].metadata?.labels,
		});
		expect(secondResources[2].spec?.podSelector).toEqual({
			matchLabels: secondResources[5].metadata?.labels,
		});
		expect(firstResources[5].spec?.volumes?.[0]?.persistentVolumeClaim).toEqual(
			{
				claimName: allocation.pvcName,
			},
		);
		expect(
			secondResources[5].spec?.volumes?.[0]?.persistentVolumeClaim,
		).toEqual({
			claimName: second.pvcName,
		});
	});

	it("reconciles an unknown attempt from absence without changing its identity", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const pod = observed.resources.find((resource) => resource.kind === "Pod");
		if (!pod) throw new Error("Missing Pod observation");
		const originalResourceVersion = pod.resourceVersion;
		await client.delete({
			kind: "Pod",
			metadata: { name: allocation.podName },
		});
		const intent: SessionSandboxDeletionProgressV1 = {
			schemaVersion: 1,
			state: "unknown",
			deleteAttemptId: "attempt-lost",
			deleteAttempted: true,
			deleteCallResult: "unknown",
			sourceGeneration: allocation.generation,
			resourceFence: allocation.resourceFence,
			managementFence: 4,
			resource: pod,
			preconditions: { uid: pod.uid, resourceVersion: originalResourceVersion },
		};
		const progress: SessionSandboxDeletionProgressV1[] = [];
		await adapter.cleanup(allocation, observed.resources, {
			managementFence: 4,
			deletionProgress: [intent],
			recordDeletionProgress: async (entry) => {
				progress.push(entry);
				return "committed";
			},
		});
		const recovered = progress.find((entry) => entry.resource.kind === "Pod");
		expect(recovered).toMatchObject({
			state: "absent",
			deleteAttemptId: "attempt-lost",
			deleteCallResult: "unknown",
			preconditions: intent.preconditions,
		});
	});

	it("records an already-absent owned resource without a prior delete attempt", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const pod = observed.resources.find((resource) => resource.kind === "Pod");
		if (!pod) throw new Error("Missing Pod observation");
		await client.delete({
			kind: "Pod",
			metadata: { name: allocation.podName },
		});
		const progress: SessionSandboxDeletionProgressV1[] = [];
		await adapter.cleanup(allocation, observed.resources, {
			managementFence: 4,
			recordDeletionProgress: async (entry) => {
				progress.push(entry);
				return "committed";
			},
		});
		expect(
			progress.filter((entry) => entry.resource.kind === "Pod").at(-1),
		).toMatchObject({
			state: "absent",
			deleteAttempted: true,
			deleteCallResult: "unknown",
		});
	});

	it("fails closed when an existing delete attempt sees resourceVersion drift", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const pod = observed.resources.find((resource) => resource.kind === "Pod");
		if (!pod) throw new Error("Missing Pod observation");
		const current = await client.read("Pod", allocation.podName);
		if (!current?.metadata) throw new Error("Missing Pod resource");
		current.metadata.resourceVersion = "drifted";
		const intent: SessionSandboxDeletionProgressV1 = {
			schemaVersion: 1,
			state: "delete-requested",
			deleteAttemptId: "attempt-drift",
			deleteAttempted: false,
			deleteCallResult: "not-attempted",
			sourceGeneration: allocation.generation,
			resourceFence: allocation.resourceFence,
			managementFence: 4,
			resource: pod,
			preconditions: { uid: pod.uid, resourceVersion: pod.resourceVersion },
		};
		await expect(
			adapter.cleanup(allocation, observed.resources, {
				managementFence: 4,
				deletionProgress: [intent],
				recordDeletionProgress: async () => "committed",
			}),
		).rejects.toMatchObject({ code: "conflict" });
	});

	it("only observes an acknowledged delete without resending or downgrading it", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const pod = observed.resources.find((resource) => resource.kind === "Pod");
		if (!pod) throw new Error("Missing Pod observation");
		const acknowledged: SessionSandboxDeletionProgressV1 = {
			schemaVersion: 1,
			state: "delete-requested",
			deleteAttemptId: "attempt-ack",
			deleteAttempted: true,
			deleteCallResult: "acknowledged",
			sourceGeneration: allocation.generation,
			resourceFence: allocation.resourceFence,
			managementFence: 4,
			resource: pod,
			preconditions: { uid: pod.uid, resourceVersion: pod.resourceVersion },
		};
		const originalDeleteResult = client.deleteResult;
		const attempted = vi.fn(async (resource: KubernetesObject) => {
			if (resource.kind === "Pod") throw new Error("delete transport lost");
			return originalDeleteResult(resource);
		});
		client.deleteResult = attempted;
		const progress: SessionSandboxDeletionProgressV1[] = [];
		await expect(
			adapter.cleanup(allocation, observed.resources, {
				managementFence: 4,
				deletionProgress: [acknowledged],
				recordDeletionProgress: async (entry) => {
					progress.push(entry);
					return "committed";
				},
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(attempted).not.toHaveBeenCalled();
		expect(
			progress.every((entry) => entry.deleteCallResult === "acknowledged"),
		).toBe(true);
	});

	it("creates idempotently and rejects a stale fence or foreign resource", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		await expect(adapter.apply(allocation)).resolves.toEqual({
			sandboxId: "sandbox-a",
			generation: 3,
			resourceFence: 9,
		});
		await expect(
			adapter.apply({ ...allocation, resourceFence: 8 }),
		).rejects.toMatchObject({ code: "conflict" });
	});

	it("serves the Session Pod over in-cluster HTTP without TLS material (ADR-0020)", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		const container = pod?.spec?.containers[0];
		expect(container?.readinessProbe?.httpGet?.scheme).toBe("HTTP");
		expect(
			container?.volumeMounts?.map(({ mountPath }) => mountPath),
		).not.toContain("/var/run/agent-infra/runtime-tls");
		expect(pod?.spec?.volumes?.some((volume) => volume.secret)).toBe(false);
		await expect(adapter.observe(allocation)).resolves.not.toMatchObject({
			status: "unknown",
		});
	});

	it("retains a matching allocated Service without replacing it during an unready Pod retry", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const service = await client.read<
			import("@kubernetes/client-node").V1Service
		>("Service", allocation.serviceName);
		if (!service?.spec) throw new Error("Missing fixture Service");
		Object.assign(service.spec, {
			clusterIP: "10.43.0.17",
			clusterIPs: ["10.43.0.17"],
			ipFamilies: ["IPv4"],
			ipFamilyPolicy: "SingleStack",
		});
		const before = structuredClone(service);
		const retry = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async replace(object) {
					if (object.kind === "Service")
						throw new Error("K3s Service replace 409");
					return client.replace(object);
				},
			},
		});
		await expect(retry.apply(allocation)).resolves.toMatchObject({
			sandboxId: allocation.sandboxId,
		});
		expect(await client.read("Service", allocation.serviceName)).toEqual(
			before,
		);
	});
	it("recovers the recorded pre-registration Pod without admitting it for new work", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = required(await client.read<V1Pod>("Pod", allocation.podName));
		const host = required(pod.spec?.containers[0]);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const { resources } = await adapter.observe(allocation);
		host.env = required(host.env).filter(
			(e) => e.name !== "AGENT_INFRA_REGISTERED_SESSION_POD_UID",
		);
		const recover = () =>
			adapter.observe(allocation, resources, "recover-original");
		expect((await adapter.observe(allocation, resources)).status).toBe(
			"unknown",
		);
		expect((await recover()).status).toBe("ready");
		host.env.push({
			name: "AGENT_INFRA_REGISTERED_SESSION_POD_UID",
			value: "drift",
		});
		expect((await recover()).status).toBe("unknown");
		host.env.pop();
		required(pod.metadata).uid = "replacement";
		expect((await recover()).status).toBe("unknown");
	});
	it("accepts the previous five-second readiness probe during rollout", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		if (!pod?.spec?.containers[0]?.readinessProbe)
			throw new Error("Missing Session Pod readiness probe");
		// Existing Pods are allowed to finish under the fenced lifecycle. The
		// compatibility is limited to the exact former period; other probe drift
		// remains unknown/conflict.
		pod.spec.containers[0].readinessProbe.periodSeconds = 5;
		expect((await adapter.observe(allocation)).status).toBe("observed");
		await expect(adapter.apply(allocation)).resolves.toMatchObject({
			sandboxId: allocation.sandboxId,
			generation: allocation.generation,
			resourceFence: allocation.resourceFence,
		});
		pod.spec.containers[0].readinessProbe.timeoutSeconds = 2;
		expect((await adapter.observe(allocation)).status).toBe("unknown");
	});
	it.each([undefined, "Always"])(
		"keeps a running legacy Pod with fsGroup policy %s without changing its resource identity",
		async (policy) => {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(allocation);
			const pod = await client.read<V1Pod>("Pod", allocation.podName);
			if (!pod?.spec?.securityContext) throw new Error("Missing Session Pod");
			expect(pod.spec.securityContext.fsGroupChangePolicy).toBe(
				"OnRootMismatch",
			);
			pod.spec.securityContext.fsGroupChangePolicy = policy;
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			const before = structuredClone(pod);
			expect((await adapter.observe(allocation)).status).toBe("ready");
			await adapter.apply(allocation);
			expect(await client.read("Pod", allocation.podName)).toEqual(before);
			// Compatibility with the former mount policy cannot hide identity drift.
			pod.spec.securityContext.fsGroup = 2000;
			expect((await adapter.observe(allocation)).status).toBe("unknown");
			await expect(adapter.apply(allocation)).rejects.toMatchObject({
				code: "conflict",
			});
		},
	);

	it("classifies bounded startup evidence from the rendered Runtime container only (#3922)", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		if (!pod) throw new Error("Missing Session Pod");
		// Status fixtures use the name the renderer wrote, so they cannot drift.
		const name = pod.spec?.containers[0]?.name;
		expect(name).toBe(sessionSandboxRuntimeContainerName);
		if (!name) throw new Error("Missing Session Pod container");
		const container: V1ContainerStatus = {
			name,
			ready: false,
			restartCount: 0,
			image: allocation.imageDigest,
			imageID: "",
		};
		const observeWith = async (
			status: Partial<V1ContainerStatus>,
			phase = "Pending",
		) => {
			pod.status = {
				phase,
				conditions: [{ type: "Ready", status: "False" }],
				containerStatuses: [{ ...container, ...status }],
			};
			const observation = await adapter.observe(allocation);
			expect(JSON.stringify(observation)).not.toMatch(/secret|private/);
			return observation;
		};
		const startupFields = (observation: object) =>
			Object.keys(observation).filter((key) =>
				["failureCode", "waitingReason", "runtimeStarting"].includes(key),
			);

		for (const reason of ["ContainerCreating", "PodInitializing"] as const) {
			const observation = await observeWith({ state: { waiting: { reason } } });
			expect(observation).toMatchObject({
				status: "observed",
				waitingReason: reason,
			});
			expect(startupFields(observation)).toEqual(["waitingReason"]);
		}
		// Started but not yet Ready, never restarted: the Host is still starting.
		const starting = await observeWith(
			{ state: { running: { startedAt: new Date(0) } } },
			"Running",
		);
		expect(starting).toMatchObject({
			status: "observed",
			runtimeStarting: true,
		});
		expect(startupFields(starting)).toEqual(["runtimeStarting"]);

		for (const reason of [
			"ErrImagePull",
			"ImagePullBackOff",
			"InvalidImageName",
		])
			expect(
				await observeWith({
					state: { waiting: { reason, message: "secret" } },
				}),
			).toMatchObject({ status: "observed", failureCode: "eci.image_pull" });
		expect(
			await observeWith({
				state: {
					waiting: { reason: "CreateContainerConfigError", message: "private" },
				},
			}),
		).toMatchObject({
			status: "observed",
			failureCode: "runtime.configuration",
		});
		for (const status of [
			{
				restartCount: 1,
				state: { running: { startedAt: new Date(0) } },
				lastState: {
					terminated: { exitCode: 1, reason: "Error", message: "secret" },
				},
			},
			{
				state: {
					terminated: { exitCode: 0, reason: "Completed", message: "private" },
				},
			},
			{
				restartCount: 2,
				state: { waiting: { reason: "CrashLoopBackOff", message: "secret" } },
			},
		] satisfies Partial<V1ContainerStatus>[]) {
			const observation = await observeWith(status, "Running");
			expect(observation).toMatchObject({
				status: "observed",
				failureCode: "runtime.startup",
			});
			expect(startupFields(observation)).toEqual(["failureCode"]);
		}

		// Another container's status is never startup evidence for this Session.
		pod.status = {
			phase: "Pending",
			containerStatuses: [
				{
					...container,
					name: "agent",
					state: { waiting: { reason: "ImagePullBackOff", message: "secret" } },
				},
			],
		};
		const unrelated = await adapter.observe(allocation);
		expect(unrelated.status).toBe("observed");
		expect(startupFields(unrelated)).toEqual([]);

		// A Ready Pod carries no startup classification.
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
			containerStatuses: [
				{
					...container,
					ready: true,
					state: { running: { startedAt: new Date(0) } },
				},
			],
		};
		const ready = await adapter.observe(allocation);
		expect(ready.status).toBe("ready");
		expect(startupFields(ready)).toEqual([]);
	});

	it("records each resource identity and blocks UID drift before any mutation", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const before = await adapter.observe(allocation);
		expect(before.resources).toHaveLength(6);
		expect(
			new Set(before.resources.map((resource) => resource.kind)).size,
		).toBe(6);
		for (const identity of before.resources) {
			expect(identity).toMatchObject({
				namespace: allocation.namespace,
				name: allocation.resourceName,
			});
			expect(identity.uid).toBeTruthy();
			expect(identity.resourceVersion).toBeTruthy();
		}
		const service = await client.read("Service", allocation.serviceName);
		if (!service?.metadata) throw new Error("Missing fixture service");
		service.metadata.uid = "replacement-service";
		let writes = 0;
		const guarded = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async replace(object) {
					writes++;
					return client.replace(object);
				},
				async create(object) {
					writes++;
					return client.create(object);
				},
				async delete(object) {
					writes++;
					return client.delete(object);
				},
			},
		});
		await expect(
			guarded.apply(allocation, before.resources),
		).rejects.toMatchObject({ code: "conflict" });
		expect(writes).toBe(0);
		await expect(
			guarded.observe(allocation, before.resources),
		).resolves.toMatchObject({ status: "unknown" });
	});

	it("accepts resourceVersion progress for the same UID and reports the new version", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const before = await adapter.observe(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		if (!pod?.metadata) throw new Error("Missing fixture Pod");
		pod.metadata.resourceVersion = "next-version";
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const after = await adapter.observe(allocation, before.resources);
		expect(after.status).toBe("ready");
		expect(
			after.resources.find((resource) => resource.kind === "Pod")
				?.resourceVersion,
		).toBe("next-version");
	});

	it("does not recreate a missing previously observed Pod without Store recovery", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const before = await adapter.observe(allocation);
		const pod = await client.read("Pod", allocation.podName);
		if (!pod) throw new Error("Missing fixture Pod");
		await client.delete(pod);
		await expect(
			adapter.apply(allocation, before.resources),
		).rejects.toMatchObject({ code: "conflict" });
		await expect(client.read("Pod", allocation.podName)).resolves.toBeNull();
	});

	it("closes Pod, Service and Secret before stopped state returns", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		await adapter.apply({ ...allocation, desiredState: "stopped" });
		await expect(client.read("Pod", allocation.podName)).resolves.toBeNull();
		await expect(
			client.read("Service", allocation.serviceName),
		).resolves.toBeNull();
		await expect(
			client.read("Secret", allocation.secretName),
		).resolves.toBeNull();
		await expect(
			client.read("PersistentVolumeClaim", allocation.pvcName),
		).resolves.toMatchObject({ metadata: { name: allocation.pvcName } });
	});

	it("reports pending until the owned Pod is ready and rejects foreign ownership", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		await expect(adapter.observe(allocation)).resolves.toMatchObject({
			status: "observed",
		});
		const pod = (await client.read("Pod", allocation.podName)) as V1Pod;
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		await expect(adapter.observe(allocation)).resolves.toMatchObject({
			status: "ready",
		});
		pod.metadata = {
			...pod.metadata,
			annotations: {
				...pod.metadata?.annotations,
				"agent-infra.agora.io/fence": "old",
			},
		};
		await expect(adapter.observe(allocation)).resolves.toMatchObject({
			status: "unknown",
		});
	});

	it("refuses to reconcile or stop a Pod controlled by SIG Core after rollback", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		if (!pod?.metadata) throw new Error("Missing Pod");
		pod.metadata.ownerReferences = [
			{
				apiVersion: "agents.x-k8s.io/v1beta1",
				kind: "Sandbox",
				name: allocation.podName,
				uid: "core-sandbox-uid",
				controller: true,
			},
		];
		await expect(adapter.observe(allocation)).resolves.toMatchObject({
			status: "unknown",
		});
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
		await expect(
			adapter.apply({ ...allocation, desiredState: "stopped" }),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await client.read("Pod", allocation.podName)).toBe(pod);
	});

	it("reports unknown when an owned resource is terminating", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read("Pod", allocation.podName);
		if (!pod?.metadata) throw new Error("Missing Pod");
		pod.metadata.deletionTimestamp = new Date();
		await expect(adapter.observe(allocation)).resolves.toMatchObject({
			status: "unknown",
		});
	});

	it("rejects PVC storage drift", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pvc = await client.read("PersistentVolumeClaim", allocation.pvcName);
		if (pvc) {
			const pvcValue = pvc as V1PersistentVolumeClaim;
			pvcValue.spec = {
				...pvcValue.spec,
				accessModes: ["ReadWriteMany"],
			};
		}
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("rejects pinned PVC storage class drift", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const pinned = { ...allocation, storageClassName: "fast" };
		await adapter.apply(pinned);
		const pvc = (await client.read(
			"PersistentVolumeClaim",
			pinned.pvcName,
		)) as V1PersistentVolumeClaim | null;
		if (pvc) {
			pvc.spec = { ...pvc.spec, storageClassName: "slow" };
		}
		await expect(adapter.apply(pinned)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("rejects an owned Pod with an extra container", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = (await client.read("Pod", allocation.podName)) as V1Pod | null;
		if (!pod?.spec) throw new Error("missing pod spec");
		pod.spec.containers.push({ name: "unexpected", image: "busybox" });
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("accepts an owned Pod when equivalent fields were reordered", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = (await client.read("Pod", allocation.podName)) as V1Pod | null;
		if (!pod?.spec?.containers[0]) throw new Error("missing runtime container");
		pod.spec.containers[0].securityContext = {
			procMount: "Default",
			seccompProfile: { type: "RuntimeDefault" },
			runAsGroup: 1000,
			runAsUser: 1000,
			runAsNonRoot: true,
			capabilities: { drop: ["ALL"] },
			readOnlyRootFilesystem: true,
			allowPrivilegeEscalation: false,
		};
		await expect(adapter.apply(allocation)).resolves.toMatchObject({
			sandboxId: allocation.sandboxId,
		});
	});

	it.each([
		[
			"image",
			(pod: V1Pod) => {
				const container = pod.spec?.containers[0];
				if (!container) throw new Error("missing runtime container");
				container.image = `registry.example.test/other@sha256:${"b".repeat(64)}`;
			},
		],
		[
			"service account",
			(pod: V1Pod) => {
				if (!pod.spec) throw new Error("missing pod spec");
				pod.spec.serviceAccountName = "foreign-account";
			},
		],
		[
			"workspace mount",
			(pod: V1Pod) => {
				const mount = pod.spec?.containers[0]?.volumeMounts?.[0];
				if (!mount) throw new Error("missing workspace mount");
				mount.mountPath = "/foreign";
			},
		],
		[
			"PVC claim",
			(pod: V1Pod) => {
				const volume = pod.spec?.volumes?.[0];
				if (!volume?.persistentVolumeClaim)
					throw new Error("missing workspace volume");
				volume.persistentVolumeClaim.claimName = "foreign-pvc";
			},
		],
		[
			"container port",
			(pod: V1Pod) => {
				const port = pod.spec?.containers[0]?.ports?.[0];
				if (!port) throw new Error("missing container port");
				port.containerPort = 9090;
			},
		],
		[
			"host port",
			(pod: V1Pod) => {
				const port = pod.spec?.containers[0]?.ports?.[0];
				if (!port) throw new Error("missing container port");
				port.hostPort = 8080;
			},
		],
		[
			"host IP",
			(pod: V1Pod) => {
				const port = pod.spec?.containers[0]?.ports?.[0];
				if (!port) throw new Error("missing container port");
				port.hostIP = "127.0.0.1";
			},
		],
		[
			"readiness probe scheme",
			(pod: V1Pod) => {
				const probe = pod.spec?.containers[0]?.readinessProbe;
				if (!probe?.httpGet) throw new Error("missing readiness probe");
				probe.httpGet.scheme = "HTTPS";
			},
		],
		[
			"readiness probe timeout",
			(pod: V1Pod) => {
				const probe = pod.spec?.containers[0]?.readinessProbe;
				if (!probe) throw new Error("missing readiness probe");
				probe.timeoutSeconds = 2;
			},
		],
	] as const)("rejects owned Pod %s drift", async (_field, mutate) => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const pod = await client.read("Pod", allocation.podName);
		mutate(pod as V1Pod);
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it.each([
		"Service",
		"NetworkPolicy",
		"PersistentVolumeClaim",
		"ServiceAccount",
		"Secret",
	] as const)(
		"fails closed on same-UID %s drift during readback",
		async (kind) => {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			const pinned = { ...allocation, storageClassName: "fast" };
			await adapter.apply(pinned);
			const pod = await client.read<V1Pod>("Pod", pinned.podName);
			if (!pod) throw new Error("Missing Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			const before = await adapter.observe(pinned);
			expect(before.status).toBe("ready");
			const resource = await client.read(kind, pinned.resourceName);
			if (!resource) throw new Error("Missing resource");
			if (kind === "Service")
				(resource as import("@kubernetes/client-node").V1Service).spec = {
					type: "ClusterIP",
					selector: { foreign: "session" },
				};
			if (kind === "NetworkPolicy")
				(resource as import("@kubernetes/client-node").V1NetworkPolicy).spec = {
					podSelector: {},
					policyTypes: ["Ingress", "Egress"],
					ingress: [{}],
					egress: [{}],
				};
			if (kind === "PersistentVolumeClaim")
				(resource as V1PersistentVolumeClaim).spec = {
					...(resource as V1PersistentVolumeClaim).spec,
					storageClassName: "slow",
				};
			if (kind === "ServiceAccount")
				(
					resource as import("@kubernetes/client-node").V1ServiceAccount
				).automountServiceAccountToken = true;
			if (kind === "Secret")
				(resource as V1Secret).data = {
					...(resource as V1Secret).data,
					token: Buffer.from("foreign-token").toString("base64"),
				};
			expect((await adapter.observe(pinned, before.resources)).status).toBe(
				"unknown",
			);
		},
	);

	it("refuses cleanup after an owned resource is replaced", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const service = await client.read("Service", allocation.serviceName);
		if (!service?.metadata) throw new Error("Missing service");
		service.metadata.uid = "replacement-service";
		await expect(
			adapter.cleanup(allocation, observed.resources, {
				recordDeletionProgress: async () => "committed",
			}),
		).rejects.toMatchObject({ code: "conflict" });
	});

	it("cleans only resources owned by the exact generation and fence", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		await expect(
			adapter.cleanup(allocation, observed.resources, {
				recordDeletionProgress: async () => "committed",
			}),
		).resolves.toMatchObject({
			schemaVersion: 1,
			sandboxId: allocation.sandboxId,
			retainedPVC: { kind: "PersistentVolumeClaim" },
		});
		for (const kind of [
			"ServiceAccount",
			"NetworkPolicy",
			"Pod",
			"Service",
			"Secret",
		] as const)
			await expect(
				client.read(
					kind,
					kind === "Pod"
						? allocation.podName
						: kind === "Service"
							? allocation.serviceName
							: kind === "ServiceAccount"
								? allocation.serviceAccountName
								: kind === "Secret"
									? allocation.secretName
									: allocation.networkPolicyName,
				),
			).resolves.toBeNull();
		await expect(
			client.read("PersistentVolumeClaim", allocation.pvcName),
		).resolves.toMatchObject({
			metadata: { name: allocation.pvcName },
		});
	});

	it("records durable delete intent, call result, and absence while retaining the PVC", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const progress: Array<{ kind: string; state: string; result: string }> = [];
		const receipt = await adapter.cleanup(allocation, observed.resources, {
			managementFence: 4,
			recordDeletionProgress: async (entry) => {
				progress.push({
					kind: entry.resource.kind,
					state: entry.state,
					result: entry.deleteCallResult,
				});
				return "committed";
			},
		});
		expect(receipt.retainedPVC?.kind).toBe("PersistentVolumeClaim");
		expect(progress).toHaveLength(15);
		expect(
			progress.filter((entry) => entry.state === "delete-requested"),
		).toHaveLength(10);
		expect(progress.filter((entry) => entry.state === "absent")).toHaveLength(
			5,
		);
		expect(
			progress.filter((entry) => entry.result === "acknowledged"),
		).toHaveLength(10);
		// The Pod goes before the Secret it references.
		expect(
			progress
				.filter((entry) => entry.state === "absent")
				.map((entry) => entry.kind),
		).toEqual(["Pod", "Secret", "Service", "NetworkPolicy", "ServiceAccount"]);
	});

	it("fails closed before DELETE when the durable CAS callback is absent", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		let deletes = 0;
		const guarded = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				deleteResult: undefined,
				async delete(object) {
					deletes++;
					return client.delete(object);
				},
			},
		});
		await expect(
			guarded.cleanup(allocation, observed.resources),
		).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(deletes).toBe(0);
	});

	it("fails closed before DELETE when the durable delete result is absent", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		let deletes = 0;
		const progress: SessionSandboxDeletionProgressV1[] = [];
		const guarded = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				deleteResult: undefined,
				async delete(object) {
					deletes++;
					return client.delete(object);
				},
			},
		});
		await expect(
			guarded.cleanup(allocation, observed.resources, {
				recordDeletionProgress: async (entry) => {
					progress.push(entry);
					return "committed";
				},
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(deletes).toBe(0);
		expect(progress).toContainEqual(
			expect.objectContaining({
				resource: expect.objectContaining({ kind: "Pod" }),
				state: "unknown",
				deleteCallResult: "unknown",
			}),
		);
	});

	it("does not treat a Kubernetes 404 delete response as acknowledged", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const progress: SessionSandboxDeletionProgressV1[] = [];
		const deleteResult = async () => "absent" as const;
		const clientWith404 = Object.assign({}, client, { deleteResult });
		const guarded = createSessionSandboxWorkloadAdapterV1({
			client: clientWith404,
		});
		await expect(
			guarded.cleanup(allocation, observed.resources, {
				recordDeletionProgress: async (entry) => {
					progress.push(entry);
					return "committed";
				},
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(
			progress.find(
				(entry) =>
					entry.resource.kind === "Pod" && entry.deleteCallResult === "unknown",
			),
		).toMatchObject({
			state: "delete-requested",
			deleteCallResult: "unknown",
		});
	});

	it("retries a terminating resource without issuing a second DELETE", async () => {
		const { resources, ...client } = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		const observed = await adapter.observe(allocation);
		const originalDeleteResult = client.deleteResult;
		let deletes = 0;
		client.deleteResult = async (object) => {
			deletes++;
			if (object.kind === "Pod") {
				const pod = resources.get(`Pod/${allocation.podName}`);
				if (!pod?.metadata) throw new Error("Missing Pod");
				pod.metadata.deletionTimestamp = new Date();
				pod.metadata.resourceVersion = "terminating";
				return "acknowledged";
			}
			return originalDeleteResult(object);
		};
		const progress: SessionSandboxDeletionProgressV1[] = [];
		const record = async (entry: SessionSandboxDeletionProgressV1) => {
			progress.push(entry);
			return "committed" as const;
		};
		await expect(
			adapter.cleanup(allocation, observed.resources, {
				deletionProgress: [],
				recordDeletionProgress: record,
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		const saved = progress.filter((entry) => entry.resource.kind === "Pod");
		await expect(
			adapter.cleanup(allocation, observed.resources, {
				deletionProgress: saved,
				recordDeletionProgress: record,
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(deletes).toBe(1);
		resources.delete(`Pod/${allocation.podName}`);
		await adapter.cleanup(allocation, observed.resources, {
			deletionProgress: saved,
			recordDeletionProgress: record,
		});
		expect(
			progress.some(
				(entry) => entry.resource.kind === "Pod" && entry.state === "absent",
			),
		).toBe(true);
	});
});

describe("Session Sandbox Runtime projection (#1466)", () => {
	const ready = async (client: ReturnType<typeof api>) => {
		const pod = await client.read<V1Pod>("Pod", allocation.podName);
		if (!pod) throw new Error("Missing Pod");
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
	};

	it("projects Runtime inputs by name and keeps both credentials in this Sandbox's Secret", () => {
		const [, , , , secret, pod] = sessionSandboxResourcesV1(allocation);
		const container = pod.spec?.containers[0];
		expect(pod.spec?.securityContext).toEqual({
			runAsNonRoot: true,
			runAsUser: 1000,
			runAsGroup: 1000,
			fsGroup: 1000,
			fsGroupChangePolicy: "OnRootMismatch",
			seccompProfile: { type: "RuntimeDefault" },
		});
		expect(container?.securityContext).toMatchObject({
			allowPrivilegeEscalation: false,
			readOnlyRootFilesystem: true,
			capabilities: { drop: ["ALL"] },
			runAsUser: 1000,
		});
		expect(pod.spec?.enableServiceLinks).toBe(false);
		expect(container?.workingDir).toBeUndefined();
		expect(container?.volumeMounts).toEqual([
			{ name: "workspace", mountPath: "/workspace" },
			{ name: "runtime-tmp", mountPath: "/tmp" },
		]);
		expect(pod.spec?.volumes?.[1]).toEqual({
			name: "runtime-tmp",
			emptyDir: { medium: "Memory", sizeLimit: "128Mi" },
		});
		const env = new Map(
			(container?.env ?? []).map((entry) => [entry.name, entry]),
		);
		expect([...env.keys()].sort()).toEqual(
			[
				"AGENT_INFRA_REGISTERED_SESSION_POD_UID",
				"AGENT_INFRA_RUNTIME_PROVIDER_EVIDENCE",
				"AGENT_INFRA_RUNTIME_PROVIDER_IMAGE_DIGEST",
				"SESSION_ID",
				"AGENT_INFRA_RUNTIME_MODEL_CONFIG",
				"AGENT_INFRA_RUNTIME_DRIVER",
				"AGENT_INFRA_RUNTIME_ISOLATION_MODE",
				"AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ENABLED",
				"AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
				"AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION",
				"AGENT_INFRA_RUNTIME_AGENT_ID",
				"AGENT_INFRA_RUNTIME_WORKER_ID",
				"AGENT_INFRA_RUNTIME_DATA_DIR",
				"PORT",
				"AGENT_INFRA_RUNTIME_GRANT_KEY_ID",
				"AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
				"AGENT_INFRA_RUNTIME_GRANT_ISSUER",
				"AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
				"AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_ORIGIN",
				"AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_SERVICE_TOKEN",
			].sort(),
		);
		expect(
			env.get("AGENT_INFRA_REGISTERED_SESSION_POD_UID")?.valueFrom,
		).toEqual({ fieldRef: { apiVersion: "v1", fieldPath: "metadata.uid" } });
		expect(env.get("AGENT_INFRA_RUNTIME_DATA_DIR")?.value).toBe(
			"/workspace/runtime",
		);
		expect(env.get("AGENT_INFRA_RUNTIME_AGENT_ID")?.value).toBe("agent-a");
		expect(env.get("AGENT_INFRA_RUNTIME_ISOLATION_MODE")?.value).toBe(
			"container-boundary",
		);
		expect(
			env.get("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ENABLED")?.value,
		).toBe("worker-v1");
		expect(env.get("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE")?.value).toBe(
			"agent-a:session-a",
		);
		expect(
			env.get("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION")?.value,
		).toBeUndefined();
		expect(
			env.get("AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION")?.valueFrom,
		).toEqual({
			secretKeyRef: {
				name: allocation.secretName,
				key: "container-boundary-attestation",
				optional: false,
			},
		});
		expect(env.get("PORT")?.value).toBe("8080");
		for (const [name, key] of [
			["AGENT_INFRA_RUNTIME_MODEL_CONFIG", "model-config"],
			["AGENT_INFRA_RUNTIME_SERVICE_TOKEN", "token"],
			["AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_SERVICE_TOKEN", "token"],
		] as const) {
			expect(env.get(name)?.value).toBeUndefined();
			expect(env.get(name)?.valueFrom).toEqual({
				secretKeyRef: { name: allocation.secretName, key, optional: false },
			});
		}
		expect(
			env.get("AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_ORIGIN")?.value,
		).toBe("http://platform-worker-native-metadata");
		// No static model Key and no deployment-level token anywhere in the Pod.
		const podJson = JSON.stringify(pod);
		expect(podJson).not.toContain("MODEL_CREDENTIAL");
		expect(podJson).not.toContain(sessionSandboxDeploymentTokenFixture);
		expect(podJson).not.toContain(required(allocation.runtime).serviceToken);
		expect(container?.envFrom).toBeUndefined();
		expect(secret).toMatchObject({
			kind: "Secret",
			type: "Opaque",
			immutable: true,
			metadata: {
				name: allocation.resourceName,
				labels: sessionSandboxLabelsV1(allocation),
			},
		});
		expect(Object.keys(secret.data ?? {}).sort()).toEqual([
			"container-boundary-attestation",
			"model-config",
			"token",
		]);
		const token = Buffer.from(secret.data?.token ?? "", "base64").toString();
		expect(token).toBe(
			sessionSandboxServiceTokenV1(
				sessionSandboxDeploymentTokenFixture,
				allocation.namespace,
				allocation.sandboxId,
			),
		);
		const modelConfig = JSON.parse(
			Buffer.from(secret.data?.["model-config"] ?? "", "base64").toString(),
		);
		expect(modelConfig.schemaVersion).toBe(4);
		expect(JSON.stringify(modelConfig)).not.toMatch(/credential/i);
	});

	it("derives a distinct token per Sandbox and namespace, never the deployment token", () => {
		const token = (namespace: string, sandboxId: string) =>
			sessionSandboxServiceTokenV1(
				sessionSandboxDeploymentTokenFixture,
				namespace,
				sandboxId,
			);
		const a = token("workload-test", "sandbox-a");
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(a).toBe(token("workload-test", "sandbox-a"));
		expect(new Set([a, token("workload-test", "sandbox-b")]).size).toBe(2);
		expect(new Set([a, token("other-namespace", "sandbox-a")]).size).toBe(2);
		// Separator-bound: concatenation cannot alias another namespace/Sandbox.
		expect(token("workload-tes", "tsandbox-a")).not.toBe(a);
		expect(a).not.toBe(sessionSandboxDeploymentTokenFixture);
		expect(
			sessionSandboxServiceTokenV1(
				"rotated-deployment-proof",
				"workload-test",
				"sandbox-a",
			),
		).not.toBe(a);
	});

	it.each([
		[
			"a deployment-level token",
			{ serviceToken: sessionSandboxDeploymentTokenFixture },
		],
		[
			"a static-key model configuration",
			{
				modelConfiguration: JSON.stringify({
					...JSON.parse(required(allocation.runtime).modelConfiguration),
					schemaVersion: 3,
				}),
			},
		],
		["a Driver/protocol mismatch", { driver: "claude" }],
		["an unknown Driver", { driver: "unknown" }],
		[
			"Messages configuration with the Codex Driver",
			{
				modelConfiguration: JSON.stringify({
					...JSON.parse(required(allocation.runtime).modelConfiguration),
					modelOptions: JSON.parse(
						required(allocation.runtime).modelConfiguration,
					).modelOptions.map((option: object) => ({
						...option,
						protocol: "anthropic-messages-v1",
						authentication: "api-key",
					})),
				}),
			},
		],
		["an extra input", { credential: "synthetic" }],
		[
			"a Session scope attestation on the Codex Driver",
			{ sessionScopeAttestation: "a".repeat(43) },
		],
	])("rejects %s before any resource write", async (_name, override) => {
		const client = api();
		let writes = 0;
		const adapter = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async create(object) {
					writes++;
					return client.create(object);
				},
			},
		});
		await expect(
			adapter.apply({
				...allocation,
				runtime: { ...allocation.runtime, ...override },
			} as PvcSessionSandboxAllocation),
		).rejects.toMatchObject({ code: "policy" });
		expect(writes).toBe(0);
	});

	it("rejects a missing native metadata Worker origin when callback egress is enabled", async () => {
		const client = api();
		let writes = 0;
		const adapter = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async create(object) {
					writes++;
					return client.create(object);
				},
			},
		});
		await expect(
			adapter.apply({
				...allocation,
				runtime: {
					...allocation.runtime,
					nativeMetadataWorkerOrigin: undefined,
				},
				egress: {
					...allocation.egress,
					nativeMetadataWorkerEgress: [
						{
							destination: {
								namespace: "platform",
								podLabels: { "app.kubernetes.io/component": "platform-worker" },
							},
							port: 3004,
						},
					],
				},
			} as PvcSessionSandboxAllocation),
		).rejects.toMatchObject({ code: "policy" });
		expect(writes).toBe(0);
	});

	it("accepts the allocation namespace for native metadata egress", () => {
		expect(() =>
			sessionSandboxResourcesV1({
				...allocation,
				egress: {
					nativeMetadataWorkerEgress: [
						{
							destination: {
								namespace: "workload-test",
								podLabels: {
									"app.kubernetes.io/component": "platform-worker",
								},
							},
							port: 3004,
						},
					],
				},
			} as PvcSessionSandboxAllocation),
		).not.toThrow();
	});

	it("accepts the release-scoped Worker selector", () => {
		expect(() =>
			sessionSandboxResourcesV1({
				...allocation,
				egress: {
					nativeMetadataWorkerEgress: [
						{
							destination: {
								namespace: "workload-test",
								podLabels: {
									"app.kubernetes.io/component": "platform-worker",
									"app.kubernetes.io/instance": "agent-infra-e2e",
								},
							},
							port: 3004,
						},
					],
				},
			} as PvcSessionSandboxAllocation),
		).not.toThrow();
	});

	it.each([
		{
			destination: { ip: "203.0.113.10" },
			port: 3004,
		},
		{
			destination: { cidr: "8.8.8.0/24" },
			port: 3004,
		},
		{
			destination: {
				namespace: "other",
				podLabels: { "app.kubernetes.io/component": "platform-worker" },
			},
			port: 3004,
		},
		{
			destination: {
				namespace: "platform",
				podLabels: { "app.kubernetes.io/component": "other" },
			},
			port: 3004,
		},
		{
			destination: {
				namespace: "platform",
				podLabels: { "app.kubernetes.io/component": "platform-worker" },
			},
			port: 22,
		},
		{
			destination: {
				namespace: "platform",
				podLabels: {
					"app.kubernetes.io/component": "platform-worker",
					"app.kubernetes.io/instance": "bad instance",
				},
			},
			port: 3004,
		},
		{
			destination: {
				namespace: "platform",
				podLabels: {
					"app.kubernetes.io/component": "platform-worker",
					"app.kubernetes.io/instance": 123,
				} as unknown as Record<string, string>,
			},
			port: 3004,
		},
		{
			destination: {
				namespace: "platform",
				podLabels: {
					"app.kubernetes.io/component": "platform-worker",
					"app.kubernetes.io/instance": "a".repeat(64),
				},
			},
			port: 3004,
		},
		{
			destination: {
				namespace: "platform",
				podLabels: {
					"app.kubernetes.io/component": "platform-worker",
					"app.kubernetes.io/instance": "agent-infra-e2e",
					extra: "selector-widening",
				},
			},
			port: 3004,
		},
	] as Array<{
		destination: WorkloadEgressDestinationV1;
		port: number;
	}>)("rejects non-Worker native metadata egress destinations", (entry) => {
		expect(() =>
			sessionSandboxResourcesV1({
				...allocation,
				egress: { nativeMetadataWorkerEgress: [entry] },
			}),
		).toThrow();
	});

	it.each([
		"AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
		"AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_X",
		"PORT",
	])("rejects owner env %s that would shadow Runtime inputs", (name) => {
		expect(() =>
			sessionSandboxResourcesV1({
				...allocation,
				env: { ...allocation.env, [name]: "caller" },
			}),
		).toThrow();
	});

	it.each([
		[
			"a runtime env value",
			(pod: V1Pod) => {
				const entry = pod.spec?.containers[0]?.env?.find(
					(item) => item.name === "AGENT_INFRA_RUNTIME_AGENT_ID",
				);
				if (!entry) throw new Error("missing env");
				entry.value = "agent-b";
			},
		],
		[
			"a credential reference",
			(pod: V1Pod) => {
				const entry = pod.spec?.containers[0]?.env?.find(
					(item) => item.name === "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
				);
				if (!entry?.valueFrom?.secretKeyRef) throw new Error("missing env");
				entry.valueFrom.secretKeyRef.name = "platform-runtime-transport";
			},
		],
		[
			"an added static model Key",
			(pod: V1Pod) => {
				pod.spec?.containers[0]?.env?.push({
					name: "AGENT_INFRA_RUNTIME_MODEL_CREDENTIAL_X",
					value: "synthetic",
				});
			},
		],
		[
			"the Pod security context",
			(pod: V1Pod) => {
				if (!pod.spec) throw new Error("missing spec");
				pod.spec.securityContext = { runAsNonRoot: true };
			},
		],
		[
			"a writable root filesystem",
			(pod: V1Pod) => {
				const context = pod.spec?.containers[0]?.securityContext;
				if (!context) throw new Error("missing security context");
				context.readOnlyRootFilesystem = false;
			},
		],
		[
			"the /tmp volume",
			(pod: V1Pod) => {
				if (!pod.spec) throw new Error("missing spec");
				pod.spec.volumes = pod.spec.volumes?.filter(
					(volume) => volume.name !== "runtime-tmp",
				);
			},
		],
		[
			"service links",
			(pod: V1Pod) => {
				if (!pod.spec) throw new Error("missing spec");
				pod.spec.enableServiceLinks = true;
			},
		],
	] as const)(
		"fails closed on Session Pod drift in %s",
		async (_name, mutate) => {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(allocation);
			await ready(client);
			const before = await adapter.observe(allocation);
			expect(before.status).toBe("ready");
			mutate((await client.read<V1Pod>("Pod", allocation.podName)) as V1Pod);
			expect((await adapter.observe(allocation, before.resources)).status).toBe(
				"unknown",
			);
			await expect(
				adapter.apply(allocation, before.resources),
			).rejects.toMatchObject({ code: "conflict" });
		},
	);

	it("records the Secret UID/resourceVersion in the readiness receipt", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		await ready(client);
		const observed = await adapter.observe(allocation);
		expect(observed.status).toBe("ready");
		const live = await client.read<V1Secret>("Secret", allocation.secretName);
		expect(
			observed.resources.find((resource) => resource.kind === "Secret"),
		).toEqual({
			kind: "Secret",
			namespace: allocation.namespace,
			name: allocation.secretName,
			uid: live?.metadata?.uid,
			resourceVersion: live?.metadata?.resourceVersion,
		});
	});

	it("reports unknown when the Secret is replaced or missing", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(allocation);
		await ready(client);
		const before = await adapter.observe(allocation);
		const live = await client.read<V1Secret>("Secret", allocation.secretName);
		if (!live?.metadata) throw new Error("Missing Secret");
		live.metadata.uid = "replacement-secret";
		expect((await adapter.observe(allocation, before.resources)).status).toBe(
			"unknown",
		);
		await client.delete(live);
		expect((await adapter.observe(allocation, before.resources)).status).toBe(
			"unknown",
		);
		await expect(
			adapter.apply(allocation, before.resources),
		).rejects.toMatchObject({ code: "conflict" });
	});

	it("does not take over a same-name external Secret", async () => {
		const client = api();
		const foreign: V1Secret = {
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			metadata: {
				namespace: allocation.namespace,
				name: allocation.secretName,
				labels: { ...sessionSandboxLabelsV1(allocation) },
			},
			data: { token: Buffer.from("foreign").toString("base64") },
		};
		await client.create(foreign);
		const before = structuredClone(
			await client.read<V1Secret>("Secret", allocation.secretName),
		);
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await expect(adapter.apply(allocation)).rejects.toMatchObject({
			code: "conflict",
		});
		expect(await client.read("Secret", allocation.secretName)).toEqual(before);
		expect(await client.read("Pod", allocation.podName)).toBeNull();
		await expect(adapter.observe(allocation)).resolves.toMatchObject({
			status: "unknown",
		});
	});
});

// #2885：#1481（按 Sandbox 投影 Runtime 输入）之前准备的来源没有模型投影，排空 allocation 的
// runtime 为 null。那时不创建 Runtime Secret，资源规格也由当时的模板渲染。
describe("drain of a source prepared before per-Sandbox Runtime inputs (#2885)", () => {
	const legacy: PvcSessionSandboxAllocation = { ...allocation, runtime: null };
	const name = allocation.resourceName;
	const kinds = [
		"NetworkPolicy",
		"PersistentVolumeClaim",
		"Pod",
		"Service",
		"ServiceAccount",
	];

	/** 带今天的归属标记，但没有 Secret，Pod 与 NetworkPolicy 的规格是旧模板的。 */
	async function seedLegacySource(
		client: ReturnType<typeof api>,
	): Promise<SessionSandboxResourceIdentityV1[]> {
		for (const resource of sessionSandboxResourcesV1(allocation)) {
			if (resource.kind === "Secret") continue;
			const old = structuredClone(resource);
			if (old.kind === "Pod") {
				const spec = (old as V1Pod).spec;
				const container = spec?.containers[0];
				if (!spec || !container) throw new Error("Missing Pod spec");
				spec.volumes = spec.volumes?.filter(
					(volume) => volume.name === "workspace",
				);
				container.volumeMounts = [
					{ name: "workspace", mountPath: "/workspace" },
				];
				delete container.readinessProbe;
				delete spec.enableServiceLinks;
			}
			if (old.kind === "NetworkPolicy") {
				const spec = (old as V1NetworkPolicy).spec;
				if (!spec) throw new Error("Missing NetworkPolicy spec");
				spec.ingress = [];
			}
			await client.create(old);
		}
		return [...client.resources.values()].map((object) => ({
			kind: object.kind as SessionSandboxResourceIdentityV1["kind"],
			namespace: allocation.namespace,
			name,
			uid: object.metadata?.uid ?? "",
			resourceVersion: object.metadata?.resourceVersion ?? "",
		}));
	}

	it("observes the source by ownership and UID for drain control, not by today's template", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const previous = await seedLegacySource(client);
		// Pod 状态更新让 resourceVersion 前进，UID 不变。
		const pod = client.resources.get(`Pod/${name}`);
		if (!pod?.metadata) throw new Error("Missing Pod");
		pod.metadata.resourceVersion = "99";

		const observed = await adapter.observe(legacy, previous, "control");
		expect(observed.status).toBe("observed");
		expect(observed.resources.map((resource) => resource.kind).sort()).toEqual(
			kinds,
		);
		expect(
			observed.resources.find((resource) => resource.kind === "Pod"),
		).toMatchObject({ uid: pod.metadata.uid, resourceVersion: "99" });

		// 当前来源（有 runtime）不放宽：缺 Secret、规格漂移仍是 unknown。
		await expect(
			adapter.observe(allocation, previous, "control"),
		).resolves.toMatchObject({ status: "unknown" });
		// 业务观测也不放宽。
		await expect(adapter.observe(legacy, previous)).resolves.toMatchObject({
			status: "unknown",
		});
	});

	it("does not identify a replaced or foreign resource by name", async () => {
		for (const change of ["uid", "fence", "session"] as const) {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			const previous = await seedLegacySource(client);
			const service = client.resources.get(`Service/${name}`);
			if (!service?.metadata?.annotations) throw new Error("Missing Service");
			if (change === "uid") service.metadata.uid = "replaced-service";
			if (change === "fence")
				service.metadata.annotations["agent-infra.agora.io/fence"] = "1";
			if (change === "session")
				service.metadata.annotations["agent-infra.agora.io/session-id"] =
					"session-other";
			await expect(
				adapter.observe(legacy, previous, "control"),
			).resolves.toMatchObject({ status: "unknown" });
		}
	});

	it("removes the four compute and route resources by UID and keeps the PVC", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const previous = await seedLegacySource(client);
		const progress: SessionSandboxDeletionProgressV1[] = [];
		const receipt = await adapter.cleanup(
			{ ...legacy, desiredState: "stopped" },
			previous,
			{
				managementFence: 4,
				recordDeletionProgress: async (entry) => {
					progress.push(entry);
					return "committed";
				},
			},
		);
		expect(receipt.removed.map((proof) => proof.resource.kind).sort()).toEqual([
			"NetworkPolicy",
			"Pod",
			"Service",
			"ServiceAccount",
		]);
		expect(receipt.retainedPVC?.uid).toBe(
			previous.find((resource) => resource.kind === "PersistentVolumeClaim")
				?.uid,
		);
		expect([...client.resources.keys()]).toEqual([
			`PersistentVolumeClaim/${name}`,
		]);
		expect(progress.some((entry) => entry.resource.kind === "Secret")).toBe(
			false,
		);
	});

	it("does not ignore an owned Secret left by an interrupted preparation", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const previous = await seedLegacySource(client);
		const secret = sessionSandboxResourcesV1(allocation).find(
			(resource) => resource.kind === "Secret",
		);
		if (!secret) throw new Error("Missing Secret");
		await client.create(structuredClone(secret));
		const observed = await adapter.observe(legacy, previous, "control");
		expect(observed.resources.map((resource) => resource.kind)).toContain(
			"Secret",
		);
		// 来源没有记录它：不随排空忽略或删除，证据不足时失败关闭。
		await expect(
			adapter.cleanup({ ...legacy, desiredState: "stopped" }, previous, {
				managementFence: 4,
				recordDeletionProgress: async () => "committed",
			}),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await client.read("Secret", name)).not.toBeNull();
	});

	it("still requires the Secret of a source prepared with Runtime inputs", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const previous = await seedLegacySource(client);
		await expect(
			adapter.cleanup({ ...allocation, desiredState: "stopped" }, previous, {
				managementFence: 4,
				recordDeletionProgress: async () => "committed",
			}),
		).rejects.toMatchObject({ code: "unavailable" });
	});
});

describe("Session Sandbox Runtime file exchange (#3276)", () => {
	const origin = "http://platform-api.agent-infra.svc:3000";
	const derived = sessionSandboxFileExchangeTokenV1(
		sessionSandboxDeploymentTokenFixture,
		{
			namespace: allocation.namespace,
			sandboxId: allocation.sandboxId,
			generation: allocation.generation,
			resourceFence: allocation.resourceFence,
		},
	);
	const runtime = allocation.runtime as SessionSandboxRuntimeInputV1;
	// #3289：文件交换 origin 总是伴随部署声明的唯一 egress，端口等于 origin 端口。
	const fileExchangeEgress = [
		{
			destination: {
				namespace: "agent-infra",
				podLabels: { "app.kubernetes.io/component": "platform-api" },
			},
			port: 3000,
		},
	];
	const enabled: PvcSessionSandboxAllocation = {
		...allocation,
		egress: { ...allocation.egress, fileExchangeEgress },
		runtime: { ...runtime, fileExchange: { origin, serviceToken: derived } },
	};
	const fileExchangeNames = [
		"AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
		"AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
	];
	const envOf = (pod: V1Pod) =>
		new Map(
			(pod.spec?.containers[0]?.env ?? []).map((entry) => [entry.name, entry]),
		);
	const decodedSecret = (secret: V1Secret) =>
		Object.fromEntries(
			Object.entries(secret.data ?? {}).map(([key, value]) => [
				key,
				Buffer.from(value, "base64").toString(),
			]),
		);

	it("injects the origin literal and a Secret reference to this Sandbox's derived token", () => {
		const [, , , , secret, pod] = sessionSandboxResourcesV1(enabled);
		const env = envOf(pod);
		expect(env.get("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN")).toEqual({
			name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
			value: origin,
		});
		expect(env.get("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN")).toEqual({
			name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
			valueFrom: {
				secretKeyRef: {
					name: enabled.secretName,
					key: "file-exchange-token",
					optional: false,
				},
			},
		});
		expect(Object.keys(secret.data ?? {}).sort()).toEqual([
			"container-boundary-attestation",
			"file-exchange-token",
			"model-config",
			"token",
		]);
		const values = decodedSecret(secret);
		expect(values["file-exchange-token"]).toBe(derived);
		// 文件交换 token 与传输 token 用途不同，取值也不同。
		expect(values["file-exchange-token"]).not.toBe(values.token);
		// AC-3：Pod env 不含任何 token 字面量，Secret 只含派生值，不含部署 token。
		const podJson = JSON.stringify(pod);
		expect(podJson).not.toContain(sessionSandboxDeploymentTokenFixture);
		expect(podJson).not.toContain(derived);
		expect(JSON.stringify(values)).not.toContain(
			sessionSandboxDeploymentTokenFixture,
		);
	});

	it("injects the same pair into a custom platform-adapter Sandbox", () => {
		const custom: PvcSessionSandboxAllocation = {
			...enabled,
			runtime: {
				...runtime,
				driver: "acp",
				modelConfiguration: "",
				fileExchange: { origin, serviceToken: derived },
				custom: {
					secretRefs: [
						{
							schemaVersion: 1,
							ownerType: "agent-owner",
							ownerId: "actor-a",
							agentId: "agent-a",
							secretId: "owner-secret",
							secretVersion: 1,
							configRevision: 1,
							algorithmVersion: "aes-256-gcm:v1",
							wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
							wrappingKeyVersion: "key-a",
							name: "owner-secret-k8s",
						},
					],
				},
			},
		};
		bindSessionSandboxCustomSecretMaterializationV1(custom, {
			data: { MODEL_API_KEY: "redacted-test-value" },
			environmentNames: ["MODEL_API_KEY"],
		});
		const [, , , , secret, pod] = sessionSandboxResourcesV1(custom);
		const env = envOf(pod);
		expect(env.get("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN")?.value).toBe(
			origin,
		);
		expect(
			env.get("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN")?.valueFrom,
		).toEqual({
			secretKeyRef: {
				name: custom.secretName,
				key: "file-exchange-token",
				optional: false,
			},
		});
		expect(decodedSecret(secret)["file-exchange-token"]).toBe(derived);
	});

	it("injects neither variable nor the Secret key without a configured origin", () => {
		const [, , , , secret, pod] = sessionSandboxResourcesV1(allocation);
		const env = envOf(pod);
		for (const name of fileExchangeNames) expect(env.has(name)).toBe(false);
		expect(Object.keys(secret.data ?? {})).not.toContain("file-exchange-token");
	});

	it.each([
		[
			"an origin with a path",
			{ origin: `${origin}/api`, serviceToken: derived },
		],
		[
			"an origin with credentials",
			{
				origin: "https://user:pass@platform-api.example.test",
				serviceToken: derived,
			},
		],
		[
			"a cleartext IP origin",
			{ origin: "http://10.0.0.1:3000", serviceToken: derived },
		],
		[
			"the deployment token instead of a derived value",
			{ origin, serviceToken: sessionSandboxDeploymentTokenFixture },
		],
		[
			"the Sandbox transport token",
			{ origin, serviceToken: runtime.serviceToken },
		],
		["a missing token", { origin }],
		[
			"an extra field",
			{ origin, serviceToken: derived, secretName: "foreign" },
		],
	])("rejects %s before any resource write", async (_name, fileExchange) => {
		const client = api();
		let writes = 0;
		const adapter = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async create(object) {
					writes++;
					return client.create(object);
				},
			},
		});
		await expect(
			adapter.apply({
				...enabled,
				runtime: { ...runtime, fileExchange },
			} as PvcSessionSandboxAllocation),
		).rejects.toMatchObject({ code: "policy" });
		expect(writes).toBe(0);
	});

	it("adds exactly one egress rule to the declared origin port (#3289 AC-1)", () => {
		const [, , disabledPolicy] = sessionSandboxResourcesV1(allocation);
		const [, , enabledPolicy] = sessionSandboxResourcesV1(enabled);
		const before = (disabledPolicy as V1NetworkPolicy).spec?.egress ?? [];
		const after = (enabledPolicy as V1NetworkPolicy).spec?.egress ?? [];
		expect(after).toHaveLength(before.length + 1);
		expect(
			after.filter(
				(rule) => !before.some((old) => isDeepStrictEqual(old, rule)),
			),
		).toEqual([
			{
				to: [
					{
						namespaceSelector: {
							matchLabels: { "kubernetes.io/metadata.name": "agent-infra" },
						},
						podSelector: {
							matchLabels: { "app.kubernetes.io/component": "platform-api" },
						},
					},
				],
				ports: [{ protocol: "TCP", port: 3000 }],
			},
		]);
		// 未配置文件交换时不生成该规则。
		expect(JSON.stringify(before)).not.toContain("platform-api");
	});

	it.each([
		[
			"egress without a configured origin",
			{ ...allocation, egress: enabled.egress },
		],
		[
			"an origin without the declared egress",
			{ ...enabled, egress: allocation.egress },
		],
		[
			"a Runtime origin on another port",
			{
				...enabled,
				runtime: {
					...runtime,
					fileExchange: {
						origin: "http://platform-api.agent-infra.svc:9000",
						serviceToken: derived,
					},
				},
			},
		],
		[
			"a second file exchange destination",
			{
				...enabled,
				egress: {
					fileExchangeEgress: [
						...fileExchangeEgress,
						{ destination: { ip: "203.0.113.10" }, port: 3000 },
					],
				},
			},
		],
		[
			"a CIDR file exchange destination",
			{
				...enabled,
				egress: {
					fileExchangeEgress: [
						{ destination: { cidr: "203.0.113.0/24" }, port: 3000 },
					],
				},
			},
		],
	])("rejects %s before any resource write (#3289)", async (_name, value) => {
		const client = api();
		let writes = 0;
		const adapter = createSessionSandboxWorkloadAdapterV1({
			client: {
				...client,
				async create(object) {
					writes++;
					return client.create(object);
				},
			},
		});
		await expect(
			adapter.apply(value as PvcSessionSandboxAllocation),
		).rejects.toMatchObject({ code: "policy" });
		expect(writes).toBe(0);
	});

	it("rejects an Owner env that shadows a file exchange variable", () => {
		for (const name of fileExchangeNames)
			expect(() =>
				sessionSandboxResourcesV1({
					...enabled,
					env: { [name]: "http://owner.example.test" },
				}),
			).toThrow(expect.objectContaining({ code: "policy" }));
	});

	it.each([
		["enabling", allocation, enabled],
		["disabling", enabled, allocation],
	] as const)(
		"treats %s file exchange as Pod and Secret drift, never an in-place update",
		async (_change, before, after) => {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			await adapter.apply(before);
			const pod = await client.read<V1Pod>("Pod", before.podName);
			if (!pod) throw new Error("Missing Pod");
			pod.status = {
				phase: "Running",
				conditions: [{ type: "Ready", status: "True" }],
			};
			const observed = await adapter.observe(before);
			expect(observed.status).toBe("ready");
			// 现有 Pod 不会保留旧 env 继续被判为就绪：调谐必须走既有的受控替换。
			expect((await adapter.observe(after, observed.resources)).status).toBe(
				"unknown",
			);
			await expect(
				adapter.apply(after, observed.resources),
			).rejects.toMatchObject({ code: "conflict" });
			const secret = await client.read<V1Secret>("Secret", before.secretName);
			expect(
				Object.keys(secret?.data ?? {}).includes("file-exchange-token"),
			).toBe(before === enabled);
		},
	);
});

describe("native Session policy binding", () => {
	it("drains a native-egress allocation without Runtime input but never creates one", async () => {
		const client = api();
		let creates = 0;
		const create = client.create.bind(client);
		client.create = async (object) => {
			creates++;
			return create(object);
		};
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const live = {
			...allocation,
			egress: { nativeEgress: nativeEgressFixture() },
		};
		await adapter.apply(live);
		const previous = (await adapter.observe(live)).resources;
		const stopped: PvcSessionSandboxAllocation = {
			...live,
			desiredState: "stopped",
			runtime: null,
		};
		const before = creates;
		await adapter.apply(stopped, previous);
		expect(creates).toBe(before);
		expect(await client.read("Pod", stopped.podName)).toBeNull();
		expect(await client.read("Service", stopped.serviceName)).toBeNull();
		expect(
			await client.read("NetworkPolicy", stopped.networkPolicyName),
		).not.toBeNull();
		expect(await client.read("Secret", stopped.secretName)).toBeNull();
		expect((await adapter.observe(stopped, [], "control")).status).toBe(
			"stopped",
		);
		expect((await adapter.observe(stopped)).status).toBe("stopped");
		await expect(
			adapter.apply({ ...stopped, desiredState: "running" }),
		).rejects.toThrow();
		expect(creates).toBe(before);
	});
	it("rejects native-egress creation for a custom Runtime", async () => {
		const client = api();
		let creates = 0;
		const create = client.create.bind(client);
		client.create = async (object) => {
			creates++;
			return create(object);
		};
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		if (!allocation.runtime) throw new Error("Missing Runtime fixture");
		await expect(
			adapter.apply({
				...allocation,
				egress: { nativeEgress: nativeEgressFixture() },
				runtime: { ...allocation.runtime, custom: { secretRefs: [] } },
			}),
		).rejects.toThrow();
		expect(creates).toBe(0);
	});

	it.each(["port", "destination", "protection", "removed"])(
		"rejects %s drift without rewriting native policy",
		async (change) => {
			const client = api();
			const adapter = createSessionSandboxWorkloadAdapterV1({ client });
			const first = {
				...allocation,
				egress: { nativeEgress: nativeEgressFixture() },
			};
			await adapter.apply(first);
			const original = await client.read<V1NetworkPolicy>(
				"NetworkPolicy",
				first.networkPolicyName,
			);
			const next = structuredClone(first);
			if (change === "port")
				next.egress.nativeEgress.destinations[0].port = 8443;
			if (change === "destination")
				next.egress.nativeEgress.destinations[0].destination.ip = "1.1.1.1";
			if (change === "protection")
				next.egress.nativeEgress.protectedNetworks.platformDatabase = [
					"10.9.0.0/16",
				];
			if (change === "removed")
				Reflect.deleteProperty(next.egress, "nativeEgress");
			await expect(adapter.apply(next)).rejects.toThrow();
			expect(
				await client.read("NetworkPolicy", first.networkPolicyName),
			).toEqual(original);
			const observed = await adapter.observe(next);
			expect(observed.status).not.toBe("ready");
		},
	);
	it("rejects additive allow rules during native Session observation", async () => {
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		const input = {
			...allocation,
			egress: { nativeEgress: nativeEgressFixture() },
		};
		await adapter.apply(input);
		client.list = async () =>
			[
				{
					kind: "NetworkPolicy",
					metadata: { name: "foreign" },
					spec: {
						podSelector: {
							matchExpressions: [{ key: "app", operator: "Exists" }],
						},
						egress: [{}],
					},
				},
			] as never;
		await expect(adapter.observe(input)).rejects.toThrow();
	});
});

async function signedSnapshotAllocation() {
	const { projectWorkspaceSnapshotMaterializerV1 } = await import(
		"./workspace-snapshot-materializer.js"
	);
	const projection = projectWorkspaceSnapshotMaterializerV1(
		[
			{
				snapshotId: "snapshot-a",
				name: "repo",
				digest: `sha256:${"b".repeat(64)}`,
				sizeBytes: 128,
				objectRef: "object-a",
				signedUrl: "https://objects.example.test/archive",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
		],
		{
			imageDigest: `registry.example.test/worker@sha256:${"c".repeat(64)}`,
			allowedOrigins: ["https://objects.example.test"],
			cacheSizeLimit: "2Gi",
			resources: {
				requests: { cpu: "100m", memory: "128Mi" },
				limits: { cpu: "1", memory: "512Mi" },
			},
			credentialSecretName: sessionSnapshotSecretNameV1(allocation),
		},
	);
	return {
		...allocation,
		workspaceSnapshotProjection: projection,
		egress: {
			workspaceSnapshotEgress: [
				{
					destination: {
						namespace: "agent-infra-d-ac-1107",
						podLabels: { app: "d-snapshot-storage" },
					},
					port: 9000,
				},
			],
		},
	};
}

it("does not create or replace workspace snapshot material while observing an archive target", async () => {
	const selected = await signedSnapshotAllocation();
	const client = api();
	const writes = [
		vi.spyOn(client, "create"),
		vi.spyOn(client, "replace"),
		vi.spyOn(client, "delete"),
	];
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await adapter.apply(selected);
	const name = sessionSnapshotSecretNameV1(selected);
	const before = structuredClone(await client.read("Secret", name));
	for (const write of writes) write.mockClear();
	const observed = await adapter.observe(selected, [], "archive-original");
	expect(observed.status).toBe("observed");
	for (const write of writes) expect(write).not.toHaveBeenCalled();
	expect(await client.read("Secret", name)).toEqual(before);
	// This same setup requires a Secret write on the existing business preparation route.
	await adapter.observe(selected);
	expect(writes.some((write) => write.mock.calls.length > 0)).toBe(true);
});

it.each([
	"bound",
	"wrong-uid",
	"wrong-controller",
	"missing",
	"non-controller",
] as const)(
	"cleans up a signed snapshot with a %s Secret owner",
	async (scenario) => {
		const selected = await signedSnapshotAllocation();
		const client = api();
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(selected);
		const observed = await adapter.observe(selected);
		expect(observed.status).toBe("observed");
		const name = sessionSnapshotSecretNameV1(selected);
		const secret = await client.read<V1Secret>("Secret", name);
		const owner = secret?.metadata?.ownerReferences?.[0];
		if (!owner) throw Error("missing snapshot owner");
		expect(owner.uid).toBe(
			observed.resources.find(({ kind }) => kind === "Pod")?.uid,
		);
		if (scenario === "missing" && secret?.metadata)
			delete secret.metadata.ownerReferences;
		if (scenario === "non-controller") {
			owner.controller = false;
			owner.uid = "other-resource";
		}
		if (scenario === "wrong-uid") owner.uid = "another-pod";
		if (scenario === "wrong-controller") owner.kind = "Sandbox";
		const cleanup = adapter.cleanup(selected, observed.resources, {
			recordDeletionProgress: async () => "committed",
		});
		if (scenario === "bound") {
			await cleanup;
			expect(await client.read("Secret", name)).toBeNull();
			expect(
				(await client.read("PersistentVolumeClaim", selected.pvcName))?.metadata
					?.uid,
			).toBe(
				observed.resources.find(({ kind }) => kind === "PersistentVolumeClaim")
					?.uid,
			);
		} else {
			await expect(cleanup).rejects.toMatchObject({ code: "conflict" });
			expect(await client.read("Secret", name)).toBe(secret);
		}
	},
);

it("creates a Session-scoped signed manifest and rejects altered snapshot init", async () => {
	const selected = await signedSnapshotAllocation();
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await adapter.apply(selected);
	const foreign: V1NetworkPolicy = {
		kind: "NetworkPolicy",
		metadata: { name: "foreign" },
		spec: { podSelector: {}, policyTypes: ["Egress"], egress: [{}] },
	};
	const list = client.list;
	client.list = async () => [foreign] as never;
	const count = client.resources.size;
	await expect(adapter.apply(selected)).rejects.toMatchObject({
		code: "policy",
	});
	expect(client.resources.size).toBe(count);
	await expect(adapter.observe(selected)).rejects.toMatchObject({
		code: "policy",
	});
	client.list = list;
	const pod = await client.read<V1Pod>("Pod", allocation.podName);
	expect(pod?.spec?.initContainers).toHaveLength(1);
	const secret = await client.read<V1Secret>(
		"Secret",
		sessionSnapshotSecretNameV1(allocation),
	);
	expect(secret?.metadata?.namespace).toBe(allocation.namespace);
	expect(secret?.metadata?.ownerReferences?.[0]?.uid).toBe(pod?.metadata?.uid);
	expect(
		sessionSnapshotSecretNameV1({ ...allocation, sandboxId: "other" }),
	).not.toBe(sessionSnapshotSecretNameV1(allocation));
	expect(
		sessionSnapshotSecretNameV1({ ...allocation, resourceFence: 10 }),
	).not.toBe(sessionSnapshotSecretNameV1(allocation));
	if (!pod?.spec?.initContainers?.[0]?.image) throw Error("no init");
	pod.status = {
		phase: "Running",
		conditions: [{ type: "Ready", status: "True" }],
	};
	const missing = await adapter.observe(selected);
	expect(missing.status).toBe("observed");
	expect(missing.workspaceSnapshot).toBeUndefined();
	pod.status = {
		phase: "Pending",
		conditions: [{ type: "Ready", status: "False" }],
		initContainerStatuses: [
			{
				name: "workspace-snapshot-materializer",
				image: pod.spec.initContainers[0].image,
				imageID: pod.spec.initContainers[0].image,
				ready: false,
				restartCount: 1,
				state: {
					waiting: { reason: "CrashLoopBackOff", message: "signature=private" },
				},
				lastState: {
					terminated: {
						exitCode: 1,
						startedAt: new Date("2026-11-07T00:00:00Z"),
						finishedAt: new Date("2026-11-07T00:00:03Z"),
						message: "secret source",
					},
				},
			},
		],
	};
	const failed = await adapter.observe(selected);
	expect(failed).toMatchObject({
		status: "observed",
		failureCode: "workspace.materialization",
		workspaceSnapshot: {
			podUid: pod.metadata?.uid,
			outcome: "failed",
			attempt: 1,
			durationMs: 3000,
		},
	});
	expect(JSON.stringify(failed)).not.toMatch(/signature|private|secret source/);
	const drift = structuredClone(pod);
	if (!drift?.spec?.initContainers?.[0]) throw Error("no init");
	drift.spec.initContainers[0].command = ["sh", "-c", "untrusted"];
	client.resources.set(`Pod/${allocation.podName}`, drift);
	const drifted = await adapter.observe(selected);
	expect(drifted.status).toBe("unknown");
	expect(drifted.workspaceSnapshot).toBeUndefined();
});

it("renders an executor reserve only with its original durable startup, while the default reserve renderer stays closed", () => {
	const { principal: _principal, channelId: _channel, ...base } = allocation;
	const binding = createCodexSessionExecutorBindingV1({
		namespace: base.namespace,
		podName: base.podName,
		agentId: base.agentId,
		conversationId: base.sessionId,
		sessionGeneration: 1,
		sandboxId: base.sandboxId,
		resourceFence: 1,
		imageDigest: base.imageDigest,
	});
	if (!base.runtime) throw new Error("Missing runtime fixture");
	const input = {
		...base,
		generation: 1,
		resourceFence: 1,
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "100m", memory: "64Mi" },
				limits: { cpu: "500m", memory: "256Mi" },
			},
		},
		runtime: {
			...base.runtime,
			codexContainerBoundaryEnabled: false,
			codexContainerBoundaryAttestation: undefined,
			sessionExecutor: {
				binding,
				attestation: codexSessionExecutorAttestationV1(
					binding,
					base.runtime.serviceToken,
				),
			},
		},
	};
	const instance = required(
		transitionExecutorInstanceV2({
			state: null,
			mutation: {
				kind: "prepare",
				bindingDigest: codexSessionExecutorBindingDigestV1(binding),
				configurationVersion: JSON.parse(input.runtime.modelConfiguration)
					.configVersion,
				timeoutMs: 60000,
				approval: {
					schemaVersion: 2,
					imageDigest: input.imageDigest,
					verificationRef: "fixture-v2",
				},
			},
			authority: {
				namespace: input.namespace,
				podName: input.podName,
				sandboxId: input.sandboxId,
				generation: 1,
				resourceFence: 1,
				configurationRevision: 1,
				imageDigest: required(input.imageDigest.split("@").at(-1)),
				now: Date.now(),
				hasUnresolvedExecution: false,
				proofVerified: false,
			},
		}),
	).state;
	const startup = {
		schemaVersion: 1 as const,
		instance,
		startupRef: instance.startupRef,
		deadlineMs: instance.expiresAt,
		writer: { owner: "worker", fence: 1 },
		projection: null,
		consumption: null,
	};
	expect(() => sessionSandboxReserveResourcesV1(input)).toThrow();
	const rendered = sessionSandboxExecutorReserveResourcesV1(input, startup);
	const business = sessionSandboxResourcesV1({
		...input,
		principal: allocation.principal,
		channelId: allocation.channelId,
		executorDrainIdentity: true,
		executorStartupDeadline: startup.deadlineMs,
		executorInstance: instance,
	});
	business[5].metadata!.annotations![
		"agent-infra.agora.io/executor-startup-deadline"
	] = String(startup.deadlineMs);
	expect(rendered).toEqual(business);
	expect(rendered[5].spec?.containers).toHaveLength(2);
	expect(
		rendered[5].spec?.volumes?.find((v) => v.name === "executor-bootstrap")
			?.secret?.secretName,
	).toBe(startup.startupRef);
	expect(
		rendered[5].spec?.containers
			.find((c) => c.name === "codex-session-executor")
			?.volumeMounts?.some((v) => v.name === "runtime-secret"),
	).toBe(false);
	for (const patch of [
		{ startupRef: "another-pod-executor-1" },
		{ deadlineMs: 0 },
	])
		expect(() =>
			sessionSandboxExecutorReserveResourcesV1(input, { ...startup, ...patch }),
		).toThrow();
	expect(() =>
		sessionSandboxExecutorReserveResourcesV1(
			{ ...input, principal: allocation.principal } as typeof input,
			startup,
		),
	).toThrow();
});

it("rejects the independent Native executor for a new ACS Session", async () => {
	const runtime = required(allocation.runtime);
	const binding = createCodexSessionExecutorBindingV1({
		namespace: allocation.namespace,
		podName: allocation.podName,
		agentId: allocation.agentId,
		conversationId: allocation.sessionId,
		sessionGeneration: allocation.generation,
		sandboxId: allocation.sandboxId,
		resourceFence: allocation.resourceFence,
		imageDigest: allocation.imageDigest,
	});
	const target: PvcSessionSandboxAllocation = {
		...allocation,
		sessionRuntimePlacement: { architecture: "amd64", compute: "acs" },
		codexSessionExecutor: {
			resources: {
				requests: { cpu: "100m", memory: "64Mi" },
				limits: { cpu: "500m", memory: "256Mi" },
			},
			placement: { architecture: "amd64" },
		},
		runtime: {
			...runtime,
			codexContainerBoundaryEnabled: false,
			codexContainerBoundaryAttestation: undefined,
			sessionExecutor: {
				binding,
				attestation: codexSessionExecutorAttestationV1(
					binding,
					runtime.serviceToken,
				),
			},
		},
	};
	const client = api();
	const adapter = createSessionSandboxWorkloadAdapterV1({ client });
	await expect(adapter.apply(target)).rejects.toMatchObject({ code: "policy" });
	expect(await client.read("Pod", target.podName)).toBeFalsy();
});

it.each(["codex", "claude", "pi", "opencode"] as const)(
	"mounts the protected p3 stdio tmpfs only in the selected %s Session companion",
	async (provider) => {
		const prior = required(allocation.runtime);
		const driver = provider === "opencode" ? "acp" : provider;
		const base = JSON.parse(prior.modelConfiguration);
		const runtime: NonNullable<PvcSessionSandboxAllocation["runtime"]> = {
			...prior,
			driver,
			transport: "paseo-sdk-pod" as const,
			codexContainerBoundaryEnabled: undefined,
			codexContainerBoundaryAttestation: undefined,
			sessionScopeAttestation: sessionScopeAttestationV1(
				prior.serviceToken,
				"agent-a:session-a",
			),
			modelConfiguration: JSON.stringify({
				...base,
				...(provider === "codex"
					? {}
					: {
							modelOptions: base.modelOptions.map((entry: object) => ({
								...entry,
								protocol: "anthropic-messages-v1",
								authentication: provider === "claude" ? "bearer" : "api-key",
							})),
						}),
				paseoStdioCandidate: {
					provider,
					sha256: "a".repeat(64),
					validUntil: Date.now() + 60_000,
					sourceCommit: "b".repeat(40),
				},
			}),
		};
		const approvedAction = {
			schemaVersion: 1 as const,
			serviceRef: "connection-fixture",
			contract: { ref: "approved-contract", revision: "r1" },
			actionId: "fixtures.read_current@v1",
			effect: "READ" as const,
			executeToolSha256: "c".repeat(64),
		};
		const selected = {
			...allocation,
			namespace: "agent-infra-preview-p3",
			runtime,
			paseoReadOnlyConnectionAction: approvedAction,
		};
		const client = api(selected.namespace);
		const adapter = createSessionSandboxWorkloadAdapterV1({ client });
		await adapter.apply(selected);
		const pod = required(await client.read<V1Pod>("Pod", selected.podName));
		const spec = required(pod.spec);
		const host = required(spec.containers[0]);
		const companion = required(spec.containers[1]);
		const actionEnv = "AGENT_INFRA_RUNTIME_PASEO_READ_ONLY_CONNECTION_ACTION";
		expect(host.env).toContainEqual({
			name: actionEnv,
			value: JSON.stringify(approvedAction),
		});
		expect(companion.env ?? []).not.toContainEqual(
			expect.objectContaining({ name: actionEnv }),
		);
		expect(spec.shareProcessNamespace).toBe(false);
		expect(spec.volumes).toContainEqual({
			name: "paseo-stdio",
			emptyDir: { medium: "Memory", sizeLimit: "1Mi" },
		});
		expect(host.volumeMounts).not.toContainEqual(
			expect.objectContaining({ name: "paseo-stdio" }),
		);
		expect(companion.volumeMounts).toContainEqual({
			name: "paseo-stdio",
			mountPath: "/run/paseo-stdio",
			subPath: "session",
		});
		expect(spec.initContainers).toContainEqual(
			expect.objectContaining({
				name: "paseo-stdio-init",
				securityContext: expect.objectContaining({
					runAsUser: 1000,
					readOnlyRootFilesystem: true,
					allowPrivilegeEscalation: false,
				}),
				volumeMounts: [{ name: "paseo-stdio", mountPath: "/run/paseo-stdio" }],
			}),
		);
		pod.status = {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
		};
		const observed = await adapter.observe(selected);
		expect(observed.status).toBe("ready");
		expect(
			(
				await adapter.observe(
					{ ...selected, paseoReadOnlyConnectionAction: undefined },
					observed.resources,
					"control",
				)
			).status,
		).toBe("observed");

		const otherSlot = { ...selected, namespace: "agent-infra-preview-p2" };
		const otherClient = api(otherSlot.namespace);
		await createSessionSandboxWorkloadAdapterV1({ client: otherClient }).apply(
			otherSlot,
		);
		const otherPod = required(
			await otherClient.read<V1Pod>("Pod", otherSlot.podName),
		);
		expect(otherPod.spec?.volumes ?? []).not.toContainEqual(
			expect.objectContaining({ name: "paseo-stdio" }),
		);
		expect(otherPod.spec?.initContainers ?? []).not.toContainEqual(
			expect.objectContaining({ name: "paseo-stdio-init" }),
		);
		expect(otherPod.spec?.containers[0]?.env ?? []).not.toContainEqual(
			expect.objectContaining({ name: actionEnv }),
		);
	},
);
