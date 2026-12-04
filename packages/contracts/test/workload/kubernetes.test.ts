import { describe, expect, it } from "vitest";

import {
	AgentWorkloadAppliedV1Schema,
	AgentWorkloadDesiredV1Schema,
	KubernetesBoundaryErrorV1Schema,
	KubernetesReconcileResultV1Schema,
	KubernetesRuntimeCapabilitiesV1Schema,
	validateAgentWorkloadAppliedV1,
	validateAgentWorkloadDesiredV1,
	validateKubernetesReconcileResultV1,
	validateWorkloadCleanupResultV1,
	validateWorkloadRouteSwitchRequestV1,
	validateWorkloadRouteSwitchResultV1,
	WorkloadCleanupRequestV1Schema,
	WorkloadCleanupResultV1Schema,
	WorkloadRouteOriginV1Schema,
	WorkloadRouteSwitchRequestV1Schema,
	WorkloadRouteSwitchResultV1Schema,
	WorkloadRouteV1Schema,
} from "../../src/workload/kubernetes.js";

const runtimeManifest = {
	schemaVersion: 1,
	interactionMode: "platform-adapter",
	protocol: "acp",
	service: { port: 8080 },
	health: { path: "/healthz" },
	capabilities: {
		modelSelection: false,
		attachments: false,
		resultFiles: false,
		connection: true,
		supplementaryInstruction: false,
	},
} as const;
const imageDigest = `sha256:${"c".repeat(64)}` as const;
const registryAdmission = {
	schemaVersion: 1,
	immutableDigest: imageDigest,
	runtimeManifest,
	runtimeManifestParsingEvidence: {
		schemaVersion: 1,
		labelName: "io.agora.agent.runtime.manifest",
		utf8ByteLength: 256,
		maxDepth: 3,
		duplicateKeysDetected: false,
		unknownFieldsDetected: false,
	},
	policyEvidence: {
		schemaVersion: 1,
		policyRef: "policy/pilot-v1",
		decisionRef: "decision_01",
		subjectRef: "subject_01",
		agentId: "agent_01",
		imageDigest,
		evaluatedAt: "2026-08-28T10:00:00Z",
	},
} as const;

const secretRef = {
	schemaVersion: 1,
	ownerType: "agent-owner",
	ownerId: "user_01",
	agentId: "agent_01",
	secretId: "secret_01",
	secretVersion: 2,
	configRevision: 7,
	algorithmVersion: "aes-256-gcm:v1",
	wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
	wrappingKeyVersion: "key-2026-08",
	name: "agent-01-secret-01-v2-r7",
} as const;

const desired = {
	schemaVersion: 1,
	requestId: "request_workload_01",
	traceId: "trace_workload_01",
	agentId: "agent_01",
	configRevision: 7,
	workloadRevision: 9,
	fence: 11,
	expectedWorkload: { state: "absent" },
	namespaceRef: "pilot-namespace",
	desiredState: "running",
	replicas: 1,
	imageDigest,
	registryAdmission,
	runtimeManifest,
	resourceProfileRef: "resource-profile/pilot-standard",
	env: { LOG_LEVEL: "info" },
	service: { name: "agent-01", port: 8080 },
	health: {
		path: "/healthz",
		timeoutSeconds: 5,
		failureThreshold: 3,
	},
	persistentVolume: {
		name: "agent-01-data",
		mountPath: "/workspace",
		storageProfileRef: "storage/pilot-rwo",
		accessMode: "ReadWriteOnce",
		retention: "retain",
	},
	serviceAccount: {
		name: "agent-01",
		kubernetesApiAccess: false,
	},
	networkPolicy: {
		deploymentPolicyRef: "network/pilot",
		ingressMode: "runtime-host-client-only",
		kubernetesApiAccess: false,
		platformDatabaseAccess: false,
		connectionDatabaseAccess: false,
		decryptionKeyringAccess: false,
	},
	route: {
		name: "agent-01",
		exposure: "internal-only",
		tlsRequired: true,
	},
	secretRefs: [secretRef],
} as const;

const applied = {
	schemaVersion: 1,
	requestId: desired.requestId,
	traceId: desired.traceId,
	agentId: desired.agentId,
	configRevision: desired.configRevision,
	workloadRevision: desired.workloadRevision,
	fence: desired.fence,
	state: "ready",
	imageDigest: desired.imageDigest,
	workloadUid: "workload_uid_01",
	observedGeneration: 4,
	resourceProfileRef: desired.resourceProfileRef,
	service: desired.service,
	healthCheck: desired.health,
	routeIntent: desired.route,
	persistentVolume: desired.persistentVolume,
	serviceAccount: desired.serviceAccount,
	networkPolicy: desired.networkPolicy,
	desiredReplicas: 1,
	readyReplicas: 1,
	serviceRef: "service/agent-01",
	serviceAccountRef: "service-account/agent-01",
	persistentVolumeRef: "pvc/agent-01-data",
	networkPolicyRef: "network-policy/agent-01",
	route: {
		state: "open",
		routeRef: "route/agent-01",
		workloadUid: "workload_uid_01",
		workloadRevision: desired.workloadRevision,
	},
	health: { state: "healthy", observedAt: "2026-08-28T10:10:00Z" },
	secretRefs: [secretRef],
	cleanupState: "not-requested",
} as const;

describe("KubernetesRuntimeAdapter V1 contract", () => {
	it("accepts only a canonical HTTPS route origin and rejects internal URL forms", () => {
		const origin = { schemaVersion: 1, origin: "https://agent.example.test" };
		expect(WorkloadRouteOriginV1Schema.parse(origin)).toEqual(origin);
		for (const value of [
			"http://agent.example.test",
			"https://agent.example.test/entry",
			"https://agent.example.test/?token=secret",
			"https://user:password@agent.example.test",
			"https://agent.example.test#fragment",
			"https://agent.example.test/",
		])
			expect(
				WorkloadRouteOriginV1Schema.safeParse({
					schemaVersion: 1,
					origin: value,
				}).success,
			).toBe(false);
	});

	it("keeps interaction origins exclusive to self-managed routes", () => {
		const origin = {
			schemaVersion: 1,
			origin: "https://agent.example.test",
		};
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...desired,
				runtimeManifest: {
					schemaVersion: 1,
					interactionMode: "self-managed",
					service: { port: 8080 },
					health: { path: "/healthz" },
				},
				registryAdmission: {
					...registryAdmission,
					runtimeManifest: {
						schemaVersion: 1,
						interactionMode: "self-managed",
						service: { port: 8080 },
						health: { path: "/healthz" },
					},
				},
				route: {
					name: desired.route.name,
					exposure: "self-managed",
					tlsRequired: true,
					interactionOrigin: origin,
				},
				networkPolicy: {
					...desired.networkPolicy,
					ingressMode: "self-managed-route",
				},
			}).success,
		).toBe(true);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...desired,
				route: { ...desired.route, interactionOrigin: origin },
			}).success,
		).toBe(false);
	});

	it("keeps the self-managed origin across A-to-B and rejects cross-mode carryover", () => {
		// Contract fixture only: live Registry admission and Kubernetes reachability remain separate evidence.
		const origin = {
			schemaVersion: 1 as const,
			origin: "https://agent.example.test",
		};
		const selfManagedManifest = {
			schemaVersion: 1 as const,
			interactionMode: "self-managed" as const,
			service: { port: 8080 },
			health: { path: "/healthz" },
		};
		const selfManagedA = {
			...desired,
			imageDigest: `sha256:${"a".repeat(64)}`,
			runtimeManifest: selfManagedManifest,
			registryAdmission: {
				...registryAdmission,
				immutableDigest: `sha256:${"a".repeat(64)}`,
				policyEvidence: {
					...registryAdmission.policyEvidence,
					imageDigest: `sha256:${"a".repeat(64)}`,
				},
				runtimeManifest: selfManagedManifest,
			},
			route: {
				name: desired.route.name,
				exposure: "self-managed" as const,
				tlsRequired: true as const,
				interactionOrigin: origin,
			},
			networkPolicy: {
				...desired.networkPolicy,
				ingressMode: "self-managed-route" as const,
			},
		};
		const selfManagedB = {
			...selfManagedA,
			workloadRevision: selfManagedA.workloadRevision + 1,
			configRevision: selfManagedA.configRevision + 1,
			imageDigest: `sha256:${"b".repeat(64)}`,
			registryAdmission: {
				...selfManagedA.registryAdmission,
				immutableDigest: `sha256:${"b".repeat(64)}`,
				policyEvidence: {
					...selfManagedA.registryAdmission.policyEvidence,
					imageDigest: `sha256:${"b".repeat(64)}`,
				},
			},
		};

		expect(validateAgentWorkloadDesiredV1(selfManagedA).route).toEqual(
			selfManagedA.route,
		);
		expect(validateAgentWorkloadDesiredV1(selfManagedB).route).toEqual(
			selfManagedB.route,
		);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...selfManagedB,
				runtimeManifest: {
					schemaVersion: 1,
					interactionMode: "platform-adapter",
					protocol: "acp",
					service: { port: 8080 },
					health: { path: "/healthz" },
				},
				registryAdmission: {
					...selfManagedB.registryAdmission,
					runtimeManifest: {
						schemaVersion: 1,
						interactionMode: "platform-adapter",
						protocol: "acp",
						service: { port: 8080 },
						health: { path: "/healthz" },
					},
				},
				route: { ...selfManagedB.route, exposure: "internal-only" },
				networkPolicy: {
					...selfManagedB.networkPolicy,
					ingressMode: "runtime-host-client-only",
				},
			}).success,
		).toBe(false);
	});

	it("accepts only correlated stopped requests as absent without a fabricated identity", () => {
		const stopped = { ...desired, desiredState: "stopped", replicas: 0 };
		const absent = {
			schemaVersion: 1,
			requestId: desired.requestId,
			traceId: desired.traceId,
			agentId: desired.agentId,
			configRevision: desired.configRevision,
			workloadRevision: desired.workloadRevision,
			fence: desired.fence,
			status: "absent",
			replicas: 0,
			routeClosed: true,
		};
		expect(validateKubernetesReconcileResultV1(stopped, absent)).toEqual(
			absent,
		);
		expect(() =>
			validateKubernetesReconcileResultV1(desired, absent),
		).toThrow();
		for (const override of [
			{ agentId: "another-agent" },
			{ fence: desired.fence + 1 },
			{ replicas: 1 },
			{ routeClosed: false },
			{ workloadUid: "fabricated" },
			{ workloadGeneration: 1 },
		]) {
			expect(() =>
				validateKubernetesReconcileResultV1(stopped, {
					...absent,
					...override,
				}),
			).toThrow();
		}
	});
	it("accepts protocol-neutral GA capabilities and rejects legacy/provider objects", () => {
		const capabilities = {
			schemaVersion: 1,
			statefulSetApiVersion: "apps/v1",
			coreApiVersion: "v1",
			networkingApiVersion: "networking.k8s.io/v1",
			routeKind: "deployment-adapter",
			namespaceScoped: true,
		} as const;

		expect(KubernetesRuntimeCapabilitiesV1Schema.parse(capabilities)).toEqual(
			capabilities,
		);
		expect(
			KubernetesRuntimeCapabilitiesV1Schema.safeParse({
				...capabilities,
				networkingApiVersion: "networking.k8s.io/v1beta1",
			}).success,
		).toBe(false);
		expect(
			KubernetesRuntimeCapabilitiesV1Schema.safeParse({
				...capabilities,
				cloudProvider: "provider-specific",
			}).success,
		).toBe(false);
	});

	it("expresses a complete running Workload without exposing Kubernetes objects", () => {
		expect(validateAgentWorkloadDesiredV1(desired)).toEqual(desired);
		const { expectedWorkload: _expectedWorkload, ...withoutExpectation } =
			desired;
		expect(
			AgentWorkloadDesiredV1Schema.safeParse(withoutExpectation).success,
		).toBe(false);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...desired,
				route: { ...desired.route, exposure: "self-managed" },
			}).success,
		).toBe(false);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...desired,
				metadata: { namespace: "must-not-cross-the-port" },
			}).success,
		).toBe(false);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...desired,
				serviceAccount: {
					...desired.serviceAccount,
					kubernetesApiAccess: true,
				},
			}).success,
		).toBe(false);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...desired,
				desiredState: "stopped",
				replicas: 1,
			}).success,
		).toBe(false);
	});

	it.each([
		[
			"Registry digest",
			{
				registryAdmission: {
					...registryAdmission,
					immutableDigest: `sha256:${"d".repeat(64)}`,
				},
			},
		],
		[
			"Registry policy Agent",
			{
				registryAdmission: {
					...registryAdmission,
					policyEvidence: {
						...registryAdmission.policyEvidence,
						agentId: "agent_02",
					},
				},
			},
		],
		[
			"Registry Runtime Manifest",
			{
				registryAdmission: {
					...registryAdmission,
					runtimeManifest: {
						...runtimeManifest,
						service: { port: 9090 },
					},
				},
			},
		],
		["Secret Agent", { secretRefs: [{ ...secretRef, agentId: "agent_02" }] }],
		[
			"Secret from a future config revision",
			{ secretRefs: [{ ...secretRef, configRevision: 8 }] },
		],
		["Runtime service port", { service: { ...desired.service, port: 9090 } }],
		[
			"Runtime health path",
			{ health: { ...desired.health, path: "/different-health" } },
		],
	])("rejects a mismatched %s before reconciliation", (_name, mismatch) => {
		expect(() =>
			validateAgentWorkloadDesiredV1({ ...desired, ...mismatch }),
		).toThrow("Desired Workload correlation mismatch");
	});

	it("accepts an immutable Secret retained from an earlier configuration", () => {
		const retained = {
			...desired,
			configRevision: desired.configRevision + 1,
		};
		expect(validateAgentWorkloadDesiredV1(retained)).toEqual(retained);
	});

	it("binds each self-managed identity choice to exactly one route policy", () => {
		const selfManagedManifest = {
			schemaVersion: 1,
			interactionMode: "self-managed",
			service: { port: 8080 },
			health: { path: "/healthz" },
		} as const;
		const selfManaged = {
			...desired,
			registryAdmission: {
				...registryAdmission,
				runtimeManifest: selfManagedManifest,
			},
			runtimeManifest: selfManagedManifest,
			route: {
				...desired.route,
				exposure: "platform-auth",
			},
			networkPolicy: {
				...desired.networkPolicy,
				ingressMode: "platform-auth-route",
			},
		} as const;

		expect(validateAgentWorkloadDesiredV1(selfManaged)).toEqual(selfManaged);
		expect(
			AgentWorkloadDesiredV1Schema.safeParse({
				...selfManaged,
				networkPolicy: {
					...selfManaged.networkPolicy,
					ingressMode: "self-managed-route",
				},
			}).success,
		).toBe(false);
	});

	it("correlates qualified and bare references to the desired claim and forbids claims for emptyDir", () => {
		expect(validateAgentWorkloadAppliedV1(desired, applied)).toEqual(applied);
		const bare = {
			...applied,
			persistentVolumeRef: desired.persistentVolume.name,
		};
		expect(validateAgentWorkloadAppliedV1(desired, bare)).toEqual(bare);
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				persistentVolumeRef: "pvc/agent-other-data",
			}),
		).toThrow("Applied Workload correlation mismatch");
		const ephemeral = { ...desired, persistentVolume: null };
		const observed = {
			...applied,
			persistentVolume: null,
			persistentVolumeRef: null,
		};
		expect(validateAgentWorkloadAppliedV1(ephemeral, observed)).toEqual(
			observed,
		);
		expect(() =>
			validateAgentWorkloadAppliedV1(ephemeral, {
				...observed,
				persistentVolumeRef: applied.persistentVolumeRef,
			}),
		).toThrow("Applied Workload correlation mismatch");
	});

	it("rejects stale or mismatched applied state", () => {
		expect(AgentWorkloadAppliedV1Schema.parse(applied)).toEqual(applied);
		expect(
			AgentWorkloadAppliedV1Schema.safeParse({
				...applied,
				readyReplicas: 0,
			}).success,
		).toBe(false);
		expect(validateAgentWorkloadAppliedV1(desired, applied)).toEqual(applied);
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				workloadRevision: desired.workloadRevision - 1,
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				secretRefs: [{ ...secretRef, secretVersion: 3 }],
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				fence: desired.fence - 1,
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				service: { ...applied.service, port: 9090 },
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				persistentVolume: {
					...applied.persistentVolume,
					storageProfileRef: "storage/other",
				},
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				serviceAccount: {
					...applied.serviceAccount,
					name: "agent-other",
				},
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				networkPolicy: {
					...applied.networkPolicy,
					deploymentPolicyRef: "network/other",
				},
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				routeIntent: { ...applied.routeIntent, name: "agent-other" },
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(() =>
			validateAgentWorkloadAppliedV1(desired, {
				...applied,
				route: { ...applied.route, workloadUid: "workload_uid_02" },
			}),
		).toThrow("Applied Workload correlation mismatch");
		expect(
			AgentWorkloadAppliedV1Schema.safeParse({
				...applied,
				state: "degraded",
				readyReplicas: 0,
				health: {
					state: "unhealthy",
					observedAt: "2026-08-28T10:10:00Z",
				},
			}).success,
		).toBe(false);
		expect(() =>
			validateAgentWorkloadAppliedV1(
				{
					...desired,
					expectedWorkload: {
						state: "present",
						workloadUid: applied.workloadUid,
						workloadGeneration: applied.observedGeneration + 1,
					},
				},
				applied,
			),
		).toThrow("Applied Workload correlation mismatch");
	});

	it("represents stale reconciliation without applying an old revision", () => {
		const stale = {
			schemaVersion: 1,
			status: "stale",
			requestId: desired.requestId,
			traceId: desired.traceId,
			agentId: desired.agentId,
			configRevision: desired.configRevision,
			workloadRevision: desired.workloadRevision,
			fence: desired.fence,
			currentConfigRevision: desired.configRevision + 1,
			currentWorkloadRevision: desired.workloadRevision + 1,
			error: {
				schemaVersion: 1,
				code: "KUBERNETES_STALE_REVISION",
				message: "A newer Workload revision is already current",
				retryable: false,
				traceId: desired.traceId,
			},
		} as const;

		expect(KubernetesReconcileResultV1Schema.parse(stale)).toEqual(stale);
		expect(validateKubernetesReconcileResultV1(desired, stale)).toEqual(stale);
		expect(() =>
			validateKubernetesReconcileResultV1(desired, {
				...stale,
				requestId: "request_workload_02",
			}),
		).toThrow("Kubernetes reconciliation correlation mismatch");
		expect(() =>
			validateKubernetesReconcileResultV1(desired, {
				...stale,
				currentConfigRevision: desired.configRevision,
				currentWorkloadRevision: desired.workloadRevision,
			}),
		).toThrow("Kubernetes reconciliation correlation mismatch");
		expect(() =>
			validateKubernetesReconcileResultV1(desired, {
				...stale,
				error: { ...stale.error, traceId: "trace_other" },
			}),
		).toThrow("Kubernetes reconciliation correlation mismatch");
	});

	it("accepts only fixed sanitized Kubernetes errors", () => {
		const error = {
			schemaVersion: 1,
			code: "KUBERNETES_APPLY_INCOMPLETE",
			message: "Kubernetes Workload did not fully converge",
			retryable: true,
			traceId: desired.traceId,
		} as const;

		expect(KubernetesBoundaryErrorV1Schema.parse(error)).toEqual(error);
		expect(
			KubernetesBoundaryErrorV1Schema.safeParse({
				...error,
				message: "pods agent-01-token-raw failed: provider detail",
			}).success,
		).toBe(false);
		expect(
			KubernetesBoundaryErrorV1Schema.safeParse({
				...error,
				code: "PROVIDER_ERROR",
			}).success,
		).toBe(false);
	});

	it("binds an applied reconciliation envelope to its nested Workload", () => {
		const result = {
			schemaVersion: 1,
			status: "applied",
			requestId: desired.requestId,
			traceId: desired.traceId,
			agentId: desired.agentId,
			configRevision: desired.configRevision,
			workloadRevision: desired.workloadRevision,
			fence: desired.fence,
			workloadUid: applied.workloadUid,
			workloadGeneration: applied.observedGeneration,
			applied,
		} as const;

		expect(validateKubernetesReconcileResultV1(desired, result)).toEqual(
			result,
		);
		expect(() =>
			validateKubernetesReconcileResultV1(desired, {
				...result,
				workloadGeneration: result.workloadGeneration + 1,
			}),
		).toThrow("Kubernetes reconciliation correlation mismatch");
	});

	it("promotes or rolls back exactly one validated route target", () => {
		const previousRoute = {
			routeRef: "route/agent-01",
			workloadUid: "workload_uid_01",
			workloadRevision: 8,
			workloadGeneration: 3,
		} as const;
		const candidateRoute = {
			...previousRoute,
			workloadRevision: desired.workloadRevision,
			workloadGeneration: applied.observedGeneration,
		} as const;
		const promote = {
			schemaVersion: 1,
			requestId: "request_route_01",
			traceId: desired.traceId,
			agentId: desired.agentId,
			fence: desired.fence,
			action: "promote",
			previousRoute,
			candidateRoute,
			candidateValidated: true,
		} as const;
		const promoted = {
			schemaVersion: 1,
			requestId: promote.requestId,
			traceId: promote.traceId,
			agentId: promote.agentId,
			fence: promote.fence,
			action: promote.action,
			status: "completed",
			routedWorkloads: [candidateRoute],
		} as const;

		expect(validateWorkloadRouteSwitchRequestV1(promote)).toEqual(promote);
		expect(validateWorkloadRouteSwitchResultV1(promote, promoted)).toEqual(
			promoted,
		);
		expect(
			WorkloadRouteSwitchRequestV1Schema.safeParse({
				...promote,
				candidateValidated: false,
			}).success,
		).toBe(false);
		expect(
			WorkloadRouteSwitchResultV1Schema.safeParse({
				...promoted,
				routedWorkloads: [previousRoute, candidateRoute],
			}).success,
		).toBe(false);
		expect(
			WorkloadRouteSwitchResultV1Schema.safeParse({
				...promoted,
				routedWorkloads: [],
			}).success,
		).toBe(false);

		const failedPromotion = {
			...promoted,
			status: "failed",
			routedWorkloads: [candidateRoute],
			error: {
				schemaVersion: 1,
				code: "KUBERNETES_ROUTE_SWITCH_FAILED",
				message: "Kubernetes route switch did not converge",
				retryable: true,
				traceId: promote.traceId,
			},
		} as const;
		expect(() =>
			validateWorkloadRouteSwitchResultV1(promote, failedPromotion),
		).toThrow("Kubernetes route switch correlation mismatch");
		expect(() =>
			validateWorkloadRouteSwitchResultV1(promote, {
				...failedPromotion,
				routedWorkloads: [
					{ ...candidateRoute, workloadUid: "workload_uid_other" },
				],
			}),
		).toThrow("Kubernetes route switch correlation mismatch");

		const rollback = {
			...promote,
			requestId: "request_route_02",
			action: "rollback",
		} as const;
		const { candidateValidated: _candidateValidated, ...rollbackRequest } =
			rollback;
		const rolledBack = {
			...promoted,
			requestId: rollbackRequest.requestId,
			action: rollbackRequest.action,
			routedWorkloads: [previousRoute],
		} as const;
		expect(
			validateWorkloadRouteSwitchResultV1(rollbackRequest, rolledBack),
		).toEqual(rolledBack);
	});

	it("correlates cleanup to the exact Workload revision", () => {
		const request = {
			schemaVersion: 1,
			requestId: "request_cleanup_01",
			traceId: "trace_cleanup_01",
			agentId: desired.agentId,
			configRevision: desired.configRevision,
			workloadRevision: desired.workloadRevision,
			workloadUid: applied.workloadUid,
			workloadGeneration: applied.observedGeneration,
			fence: desired.fence,
			persistentVolumeIntent: "delete-new",
		} as const;
		const result = {
			...request,
			status: "completed",
			routeClosed: true,
			removed: {
				route: true,
				workload: true,
				service: true,
				serviceAccount: true,
				networkPolicy: true,
				configuration: true,
				secrets: true,
				persistentVolume: true,
			},
		} as const;

		expect(WorkloadCleanupRequestV1Schema.parse(request)).toEqual(request);
		expect(WorkloadCleanupResultV1Schema.parse(result)).toEqual(result);
		expect(validateWorkloadCleanupResultV1(request, result)).toEqual(result);
		expect(
			validateWorkloadCleanupResultV1(request, {
				...result,
				removed: { ...result.removed, secrets: false },
			}),
		).toMatchObject({
			status: "completed",
			removed: { secrets: false },
		});
		expect(() =>
			validateWorkloadCleanupResultV1(request, {
				...result,
				workloadUid: "workload_uid_02",
			}),
		).toThrow("Workload cleanup correlation mismatch");
		expect(
			WorkloadCleanupResultV1Schema.safeParse({
				...result,
				providerOperationId: "must-not-cross-the-port",
			}).success,
		).toBe(false);
		expect(
			WorkloadCleanupResultV1Schema.safeParse({
				...result,
				removed: { ...result.removed, service: false },
			}).success,
		).toBe(false);
		const closingRoute = {
			...request,
			status: "in-progress",
			phase: "closing-route",
			routeClosed: false,
			removed: {
				route: false,
				workload: false,
				service: false,
				serviceAccount: false,
				networkPolicy: false,
				configuration: false,
				secrets: false,
				persistentVolume: false,
			},
		} as const;
		expect(validateWorkloadCleanupResultV1(request, closingRoute)).toEqual(
			closingRoute,
		);
		expect(
			WorkloadCleanupResultV1Schema.safeParse({
				...closingRoute,
				removed: { ...closingRoute.removed, workload: true },
			}).success,
		).toBe(false);

		const retainRequest = {
			...request,
			persistentVolumeIntent: "retain-existing",
		} as const;
		expect(() =>
			validateWorkloadCleanupResultV1(retainRequest, {
				...closingRoute,
				persistentVolumeIntent: "retain-existing",
				phase: "removing-resources",
				routeClosed: true,
				removed: { ...closingRoute.removed, persistentVolume: true },
			}),
		).toThrow("Workload cleanup correlation mismatch");
	});
});

it("binds public paths to self-managed routes with a canonical origin and matching resource", () => {
	const name = `agent-${"a".repeat(32)}`;
	const route = {
		name,
		exposure: "self-managed",
		tlsRequired: true,
		interactionOrigin: {
			schemaVersion: 1,
			origin: "https://apps.example.test",
		},
		interactionPath: `/a/${name}/`,
	};
	expect(WorkloadRouteV1Schema.safeParse(route).success).toBe(true);
	for (const change of [
		{ interactionOrigin: undefined },
		{ name: "other" },
		{ interactionPath: "/a/../" },
		{ interactionPath: "/a/%2f/" },
		{ interactionPath: `/a/agent-${"b".repeat(32)}/` },
		{ exposure: "internal-only" },
		{ exposure: "platform-auth" },
	])
		expect(
			WorkloadRouteV1Schema.safeParse({ ...route, ...change }).success,
		).toBe(false);
});
