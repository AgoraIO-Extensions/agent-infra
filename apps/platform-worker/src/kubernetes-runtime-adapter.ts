import { isDeepStrictEqual } from "node:util";
import type {
	MultiServiceResourceCapV1,
	MultiServiceResourceProfileV1,
} from "@agent-infra/contracts/pilot";
import {
	type AgentWorkloadDesiredV1,
	type SecretActivationFenceV1,
	validateKubernetesReconcileResultV1,
	validateWorkloadCleanupResultV1,
	validateWorkloadRouteSwitchRequestV1,
	validateWorkloadRouteSwitchResultV1,
	WorkloadCleanupRequestV1Schema,
} from "@agent-infra/contracts/workload";
import {
	type RuntimeModelProjectionV1,
	type RuntimeModelProjectionV4,
	runtimeModelInjectionV1,
	runtimeModelInjectionV4,
	type StandardTemplateModelBindingV1,
	validateRuntimeModelProjectionV1,
	validateRuntimeModelProjectionV4,
	validateStandardTemplateModelBindingsV1,
} from "@agent-infra/model-catalog";
import {
	type WorkloadObservationV1,
	WorkloadPreflightRejectedErrorV1,
} from "@agent-infra/platform-core";
import type {
	KubernetesObject,
	V1EnvVar,
	V1Ingress,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
	V1Secret,
	V1Service,
	V1ServiceAccount,
	V1StatefulSet,
} from "@kubernetes/client-node";
import {
	type AgentWorkloadPlacementV1,
	acsPodMetadataV1,
	agentWorkloadPlacementRecordV1,
	effectiveAgentWorkloadPlacementV1,
	type SessionRuntimePlacementV1,
} from "./agent-workload-placement.js";
import type { CodexSessionExecutorPolicyV1 } from "./codex-session-executor.js";
import {
	type RuntimeConnectionConsumerSnapshotsByAgentV1,
	runtimeConnectionConsumerProjectionV1,
	runtimeConnectionConsumerSnapshotForAgentV1,
	runtimeConnectionInstallationOAuthPublicationForAgentV1,
	runtimeConnectionInstallationRevisionForAgentV1,
	runtimeConnectionUnconfiguredForAgentV1,
} from "./connection-consumer-projection.js";
import {
	type WorkerKubernetesClientV1,
	WorkloadKubernetesError,
	type WorkloadResourceKind,
} from "./kubernetes-client.js";
import { createKubernetesWorkloadCleanupV1 } from "./kubernetes-runtime-cleanup.js";
import {
	agentAnnotation,
	containsDesired,
	controllerAnnotationPrefix,
	desiredAnnotation,
	eciImageCacheMatchCountRequestAnnotation,
	fingerprintAnnotation,
	hasClosedSelectorCollision,
	hasSameStructure,
	matchesIngress,
	matchesNetworkPolicySpec,
	matchesServiceSpec,
	modelFingerprintAnnotation,
	ownerLabel,
	type RouteSelectorMode,
	resourceFingerprint,
	revisionLabel,
	routeSelector,
	secretConfigRevisionAnnotation,
	secretFenceAnnotation,
	secretIdAnnotation,
	secretUidAnnotation,
	secretVersionAnnotation,
	workloadImagePullSpecV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-comparison.js";
import { createKubernetesWorkloadPolicyHelpersV1 } from "./kubernetes-runtime-policy.js";
import { skillHubRuntimeBindingV1 } from "./kubernetes-runtime-skill-mount.js";
import {
	createMultiServiceRuntimeOperations,
	isMultiService,
	type MultiServiceHealthDiagnosticV1,
} from "./multi-service-runtime.js";
import {
	matchesSigCoreSdkTrialBinding,
	sigCoreSdkTrialImageFromDeployment,
} from "./sig-core-sdk-trial.js";
import {
	readSkillHubDeliveryV1,
	skillHubDeliveryProjectionV1,
} from "./skill-hub-delivery.js";
import { createWorkloadHostnameCertificatesV1 } from "./workload-hostname-certificates.js";
import {
	applyWorkspaceSnapshotProjectionV1,
	type WorkspaceSnapshotPodProjectionV1,
	workspaceSnapshotCacheNameV1,
	workspaceSnapshotWorkloadProjectionV1,
} from "./workspace-snapshot-materializer.js";
import {
	type WorkspaceSnapshotObservationCallbackV1,
	workspaceSnapshotPodObservationV1,
} from "./workspace-snapshot-observation.js";
import { writeWorkspaceSnapshotSecretV1 } from "./workspace-snapshot-secret.js";

const selectorNamePattern = /^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const snapshotCacheUidAnnotation = "agent-infra.agora.io/workspace-cache-uid";
const selectorPrefixPattern =
	/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/;
const selectorValuePattern =
	/^(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/;

function validPodSelector(value: Readonly<Record<string, string>> | undefined) {
	return (
		value !== undefined &&
		Object.keys(value).length > 0 &&
		Object.entries(value).every(([key, label]) => {
			const parts = key.split("/");
			const name = parts.at(-1) ?? "";
			const prefix = parts.length === 2 ? parts[0] : undefined;
			return (
				(parts.length === 1 ||
					(parts.length === 2 &&
						typeof prefix === "string" &&
						prefix.length <= 253 &&
						selectorPrefixPattern.test(prefix))) &&
				selectorNamePattern.test(name) &&
				selectorValuePattern.test(label)
			);
		})
	);
}

import {
	hasAdditionalEgressPolicyV1,
	nativeEgressPolicyAnnotationV1,
	requireWorkspaceSnapshotEgressV1,
	type WorkloadEgressPolicyV1,
	workloadEgressRulesV1,
} from "./workload-network.js";
import { WorkloadProbeIncompleteErrorV1 } from "./workload-probe-failure.js";
import {
	isWorkloadFileExchangeEgressCurrentV1,
	validateWorkloadRuntimeAuthV1,
	type WorkloadRuntimeAuthV1,
} from "./workload-runtime-auth.js";

export { workloadResourceNameV1 } from "./kubernetes-runtime-comparison.js";

export { skillHubWorkloadMountRootV1 } from "./kubernetes-runtime-skill-mount.js";

export interface KubernetesWorkloadPolicyV1 extends WorkloadEgressPolicyV1 {
	readonly sigCoreSdkTrialImage?: string;
	/** Original Codex SDK image retained after new Core admissions stop. */
	readonly sigCoreRetainedSdkImage?: string;
	/** Immutable Worker image containing the credential-free Skill init entrypoint. */
	readonly skillDeliveryImage?: string;
	/** Deployment-owned pull Secret used only for private Workload images. */
	readonly imagePullSecretName?: string;
	/** Explicit deployment approval for the Codex container-boundary mode. */
	readonly codexContainerBoundaryEnabled?: boolean;
	/** Worker-owned approval for standard keyless Codex business Sessions only. */
	readonly codexSessionExecutor?: CodexSessionExecutorPolicyV1;
	/** Deployment-reviewed consumers; absent does not permit V2 production. */
	readonly executorInstanceStartupApprovals?: readonly {
		schemaVersion: 2;
		imageDigest: string;
		verificationRef: string;
	}[];
	/** Validated deployment copy, never an Agent/request environment value. */
	readonly connectionConsumerSnapshot?: string | null;
	readonly connectionConsumerSnapshotsByAgent?: RuntimeConnectionConsumerSnapshotsByAgentV1;
	readonly connectionInstallationRevisionsByAgent?: Readonly<
		Record<string, string | null>
	>;
	/** Explicit deployment opt-in for the Host OAuth publication path. */
	readonly connectionInstallationOAuthPublicationsByAgent?: Readonly<
		Record<string, boolean>
	>;
	/** Captured nonsecret supply ref/revision tuple; null keeps selection unavailable. */
	readonly connectionInstallationRevision?: string | null;
	readonly connectionInstallationOAuthPublication?: boolean;
	/** Deployment-owned narrowing for the signed p3 candidate only. */
	readonly paseoReadOnlyConnectionAction?: import("@agent-infra/contracts/runtime").PaseoReadOnlyConnectionActionV1;
	readonly namespace: string;
	readonly namespaceRef: string;
	readonly resourceProfileRef: string;
	readonly storageProfileRef: string;
	readonly networkPolicyRef: string;
	readonly resources: {
		readonly requests: { readonly cpu: string; readonly memory: string };
		readonly limits: { readonly cpu: string; readonly memory: string };
	};
	readonly storageSize: string;
	readonly storageClassName?: string;
	readonly imageRepository: string;
	readonly workerSelector: Readonly<Record<string, string>>;
	/** Deployment-approved values for region/zone labels injected into live Pods. */
	readonly allowedPodTopologyLabelValues?: Readonly<
		Record<string, readonly string[]>
	>;
	/**
	 * Deployment-authoritative placement for every Agent-level Pod (Spec §10.1,
	 * ADR-0049). Owner, Manifest and request inputs cannot supply scheduling fields.
	 */
	readonly agentWorkloadPlacement?: AgentWorkloadPlacementV1;
	readonly sessionRuntimePlacement?: SessionRuntimePlacementV1;
	readonly piSessionPlacement?: AgentWorkloadPlacementV1;
	/** Optional deployment-owned Platform API selector for platform-auth routes. */
	readonly platformApiSelector?: Readonly<Record<string, string>>;
	readonly routeNamespace: string;
	readonly routeSelector: Readonly<Record<string, string>>;
	readonly ingressClassName: string;
	readonly routeHostSuffix: string;
	readonly pathRoutes?: import("./workload-public-route.js").WorkloadPathRoutesV1;
	readonly hostnameRoutes?: import("./workload-public-route.js").WorkloadHostnameRoutesV1;
	readonly tlsSecretName: string;
	/** Deployment-owned profiles used only by multi-service workloads. */
	readonly multiServiceResourceProfiles?: readonly MultiServiceResourceProfileV1[];
	readonly multiServiceResourceCap?: MultiServiceResourceCapV1;
	/** Trusted deployment auth integration; applied only to platform-auth routes. */
	readonly platformAuthAnnotations: Readonly<Record<string, string>>;
	readonly providerCapabilityEvidence?: readonly (import("@agent-infra/agent-runtime").ProviderCapabilityEvidence & {
		readonly configVersion: string;
	})[];
	readonly runtimeAuth?: WorkloadRuntimeAuthV1;
}

export function createKubernetesRuntimeAdapterV1(options: {
	/** Original verified control observes identity/spec without current delivery assertions. */
	readonly connectionConsumerControl?: boolean;
	readonly client: WorkerKubernetesClientV1;
	readonly policy: KubernetesWorkloadPolicyV1;
	/**
	 * Current persistent Connection source check (Spec §13.5.7). Called before a cached
	 * static or shared Consumer snapshot is delivered to a running Pod; false or a
	 * thrown error closes that delivery. Stop, drain, cleanup and control never call it.
	 */
	readonly connectionDeliveryCurrent?: (agentId: string) => Promise<boolean>;
	readonly connectionUnconfiguredCurrent?: (
		agentId: string,
	) => Promise<boolean>;
	readonly connectionManualCurrent?: (agentId: string) => Promise<boolean>;
	/** Supplied from Worker persistent state, never restored from live annotations. */
	readonly modelProjection?:
		| RuntimeModelProjectionV1
		| RuntimeModelProjectionV4;
	/** Candidate-owned trusted tuple; never a global policy Driver. */
	readonly standardTemplateBinding?: StandardTemplateModelBindingV1;
	/** Server-derived snapshot materialization; absent means no snapshot input. */
	readonly workspaceSnapshotProjection?: WorkspaceSnapshotPodProjectionV1;
	readonly onWorkspaceSnapshot?: WorkspaceSnapshotObservationCallbackV1;
	readonly archiveReadOnly?: true;
	/** Deployment-owned service token retained in Worker memory for attestation only. */
	readonly containerBoundaryServiceToken?: string;
	readonly probe: (input: {
		readonly desired: AgentWorkloadDesiredV1;
		readonly serviceOrigin: string;
		/** 本次观测到的唯一就绪 Pod，用于绑定签名 readiness 结果（#1889）。 */
		readonly podUid?: string;
		readonly podResourceVersion?: string;
	}) => Promise<boolean>;
	readonly onHealthDiagnostic?: (
		diagnostic: MultiServiceHealthDiagnosticV1,
	) => void;
}) {
	const { client } = options;
	const policy = structuredClone(options.policy);
	if (options.workspaceSnapshotProjection)
		requireWorkspaceSnapshotEgressV1(policy.workspaceSnapshotEgress);
	skillHubDeliveryProjectionV1(undefined, policy.skillDeliveryImage);
	workloadImagePullSpecV1(policy.imagePullSecretName);
	sigCoreSdkTrialImageFromDeployment(
		policy.sigCoreSdkTrialImage,
		policy.namespace,
	);
	const multiService = createMultiServiceRuntimeOperations({
		client,
		policy,
		onHealthDiagnostic: options.onHealthDiagnostic,
	});
	const hostnameCertificates = createWorkloadHostnameCertificatesV1({
		client,
		policy,
	});
	const connectionInstallationRevision = policy.connectionInstallationRevision;
	workloadEgressRulesV1(policy);
	if (policy.runtimeAuth) validateWorkloadRuntimeAuthV1(policy.runtimeAuth);
	// #3289：注入文件交换 origin 时必须同时有到该 origin 端口的唯一 egress，反之亦然。
	if (
		!isWorkloadFileExchangeEgressCurrentV1(
			policy.runtimeAuth?.fileExchangeOrigin,
			policy.fileExchangeEgress,
		)
	)
		throw new WorkloadKubernetesError("policy");
	const modelProjection =
		options.modelProjection === undefined
			? undefined
			: options.modelProjection.schemaVersion === 4
				? validateRuntimeModelProjectionV4(options.modelProjection)
				: validateRuntimeModelProjectionV1(options.modelProjection);
	const standardTemplateBinding =
		options.standardTemplateBinding === undefined
			? undefined
			: validateStandardTemplateModelBindingsV1([
					options.standardTemplateBinding,
				])[0];
	const templateBinding =
		standardTemplateBinding ?? modelProjection?.standardTemplateBinding;
	if (!templateBinding || policy.nativeEgress?.mode === "public-web")
		delete (policy as { nativeEgress?: unknown }).nativeEgress;
	const egress = workloadEgressRulesV1(
		options.workspaceSnapshotProjection
			? policy
			: { ...policy, workspaceSnapshotEgress: undefined },
	);
	const imageRepository =
		templateBinding?.imageRepository ?? policy.imageRepository;
	const connectionFor = (agentId?: string) =>
		runtimeConnectionConsumerProjectionV1(
			options.connectionConsumerControl
				? undefined
				: agentId === undefined
					? policy.connectionConsumerSnapshot
					: runtimeConnectionConsumerSnapshotForAgentV1(
							policy.connectionConsumerSnapshot,
							policy.connectionConsumerSnapshotsByAgent,
							agentId,
						),
			options.connectionConsumerControl
				? undefined
				: agentId === undefined
					? policy.connectionInstallationRevision
					: runtimeConnectionInstallationRevisionForAgentV1(
							policy.connectionInstallationRevision,
							policy.connectionInstallationRevisionsByAgent,
							agentId,
						),
			templateBinding,
			options.connectionConsumerControl
				? undefined
				: agentId === undefined
					? policy.connectionInstallationOAuthPublication
					: runtimeConnectionInstallationOAuthPublicationForAgentV1(
							policy.connectionInstallationOAuthPublication,
							policy.connectionInstallationOAuthPublicationsByAgent,
							agentId,
						),
		);
	// Validate shared deployment inputs before any resource operation.
	connectionFor();

	if (
		standardTemplateBinding !== undefined &&
		(!modelProjection ||
			!isDeepStrictEqual(
				modelProjection.standardTemplateBinding,
				standardTemplateBinding,
			))
	)
		throw new WorkloadKubernetesError("policy");
	const modelInjection = modelProjection
		? modelProjection.schemaVersion === 4
			? runtimeModelInjectionV4(modelProjection)
			: runtimeModelInjectionV1(modelProjection)
		: undefined;
	if (
		client.namespace !== policy.namespace ||
		!Object.keys(policy.workerSelector).length ||
		!Object.keys(policy.routeSelector).length ||
		(policy.platformApiSelector !== undefined &&
			!validPodSelector(policy.platformApiSelector)) ||
		Object.keys(policy.platformAuthAnnotations).some((key) =>
			key.startsWith(controllerAnnotationPrefix),
		)
	)
		throw new WorkloadKubernetesError("policy");
	const {
		modelBindings,
		workloadPodSpec,
		workloadEnvironment,
		environmentSecrets,
		podReferencesSecret,
		matchesModelSecret,
		selector,
		isOwnedSecret,
		isLiveOwnedImmutableSecret,
		desired,
		metadata,
		own,
		hasCurrentMetadata,
		hasRecoveryMetadata,
		hasSafeRoutingMetadata,
		hasSafeServiceAccount,
		hasControllingWorkloadOwner,
		placementRecord,
		hasSafePodMetadata,
		hasUnsafePodSpec,
		hasDriftedImmutableStatefulSetSpec,
		hasDriftedStatefulSetSpec,
		normalizeStatefulSetSpecRevision,
		canResumeScaledDownStatefulSet,
		serviceSpec,
		persistentVolumeClaimSpec,
		matchesPersistentVolumeClaimSpec,
		ingress,
		hasDriftedPodSpec,
		networkPolicy,
	} = createKubernetesWorkloadPolicyHelpersV1({
		workspaceSnapshotProjection: options.workspaceSnapshotProjection,
		connectionConsumerControl: options.connectionConsumerControl,
		policy,
		imageRepository,
		modelProjection,
		modelInjection,
		standardTemplateBinding,
		containerBoundaryServiceToken: options.containerBoundaryServiceToken,
		egress,
	});
	function persistentVolumeNames(value: AgentWorkloadDesiredV1) {
		if (policy.sigCoreSdkTrialImage) return [];
		const projection = workspaceSnapshotWorkloadProjectionV1(
			value,
			options.workspaceSnapshotProjection,
		);
		return [
			...(value.persistentVolume ? [value.persistentVolume.name] : []),
			...(projection?.volumes.some((volume) => volume.persistentVolumeClaim)
				? [workspaceSnapshotCacheNameV1(value.agentId)]
				: []),
		];
	}

	async function ensurePersistentVolume(
		value: AgentWorkloadDesiredV1,
		name: string,
	) {
		const pvc = await client.read<V1PersistentVolumeClaim>(
			"PersistentVolumeClaim",
			name,
		);
		if (!pvc) {
			return put<V1PersistentVolumeClaim>(
				{
					apiVersion: "v1",
					kind: "PersistentVolumeClaim",
					metadata: metadata(value, name),
					spec: persistentVolumeClaimSpec(),
				},
				value,
			);
		}
		own(pvc, value.agentId, value.workloadRevision, value.fence);
		if (
			pvc.metadata?.deletionTimestamp ||
			!matchesPersistentVolumeClaimSpec(pvc.spec)
		)
			throw new WorkloadKubernetesError("conflict");
		if (
			pvc.metadata?.labels?.[revisionLabel] !==
				String(value.workloadRevision) ||
			pvc.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
				String(value.fence)
		) {
			const expected = metadata(value, name);
			return client.replace({
				...pvc,
				metadata: {
					...pvc.metadata,
					labels: { ...pvc.metadata?.labels, ...expected.labels },
					annotations: {
						...pvc.metadata?.annotations,
						...expected.annotations,
					},
				},
			});
		}
		return pvc;
	}

	function assertRecoveryWorkload(
		current: V1StatefulSet,
		value: AgentWorkloadDesiredV1,
	) {
		own(current, value.agentId, value.workloadRevision, value.fence);
		if (
			!current.metadata?.uid ||
			!current.metadata.resourceVersion ||
			current.metadata.deletionTimestamp ||
			!Number.isSafeInteger(current.metadata.generation) ||
			(current.metadata.generation ?? 0) < 1 ||
			!hasCurrentMetadata(current, value) ||
			hasDriftedImmutableStatefulSetSpec(value, current.spec) ||
			hasDriftedStatefulSetSpec(
				value,
				current.spec,
				placementRecord(current),
			) ||
			(value.expectedWorkload.state === "present" &&
				(current.metadata.uid !== value.expectedWorkload.workloadUid ||
					(current.metadata.generation ?? 0) <
						value.expectedWorkload.workloadGeneration))
		)
			throw new WorkloadKubernetesError("conflict");
	}
	async function put<T extends KubernetesObject>(
		object: T,
		value: AgentWorkloadDesiredV1,
		recovery = false,
		expectedUid?: string,
	): Promise<T> {
		const kind = object.kind as WorkloadResourceKind;
		const current = await client.read<T>(kind, object.metadata?.name ?? "");
		if (expectedUid !== undefined && current?.metadata?.uid !== expectedUid)
			throw new WorkloadKubernetesError("conflict");
		if (current) {
			own(current, value.agentId, value.workloadRevision, value.fence);
			if (current.metadata?.deletionTimestamp)
				throw new WorkloadKubernetesError("conflict");
		}
		if (
			current &&
			kind === "StatefulSet" &&
			hasDriftedImmutableStatefulSetSpec(value, (current as V1StatefulSet).spec)
		)
			throw new WorkloadKubernetesError("conflict");
		if (recovery) {
			if (kind !== "StatefulSet") throw new WorkloadKubernetesError("policy");
			if (current) {
				assertRecoveryWorkload(current as V1StatefulSet, value);
				return current;
			}
			if (value.expectedWorkload.state === "present")
				throw new WorkloadKubernetesError("conflict");
		}
		const hash = resourceFingerprint(object);
		object.metadata = {
			...object.metadata,
			annotations: {
				...object.metadata?.annotations,
				[fingerprintAnnotation]: hash,
			},
		};
		if (!current) return client.create(object);
		let expected: KubernetesObject = object;
		if (
			kind === "StatefulSet" &&
			current.metadata?.annotations?.[fingerprintAnnotation] !== hash &&
			((current as V1StatefulSet).spec?.template.spec?.containers[0]
				?.readinessProbe?.periodSeconds ?? 10) === 10
		) {
			// Preserve an unchanged legacy workload until its next lifecycle change.
			const legacy = structuredClone(object) as V1StatefulSet;
			const probe = legacy.spec?.template.spec?.containers[0]?.readinessProbe;
			if (probe?.periodSeconds === 1) {
				delete probe.periodSeconds;
				legacy.metadata = {
					...legacy.metadata,
					annotations: {
						...legacy.metadata?.annotations,
						[fingerprintAnnotation]: resourceFingerprint(legacy),
					},
				};
				expected = legacy;
			}
		}
		if (
			current.metadata?.annotations?.[fingerprintAnnotation] ===
				expected.metadata?.annotations?.[fingerprintAnnotation] &&
			containsDesired(current, expected) &&
			(!["Service", "NetworkPolicy"].includes(kind) ||
				hasSafeRoutingMetadata(value, current)) &&
			(kind !== "ServiceAccount" ||
				hasSafeServiceAccount(value, current as V1ServiceAccount)) &&
			(kind !== "Service" ||
				matchesServiceSpec(
					(current as V1Service).spec,
					(object as V1Service).spec,
				)) &&
			(kind !== "NetworkPolicy" ||
				matchesNetworkPolicySpec(
					(current as V1NetworkPolicy).spec,
					(object as V1NetworkPolicy).spec,
				)) &&
			(kind !== "StatefulSet" ||
				!hasDriftedStatefulSetSpec(
					value,
					(current as V1StatefulSet).spec,
					placementRecord(current as V1StatefulSet),
				)) &&
			(kind !== "Ingress" ||
				matchesIngress(current as V1Ingress, object as V1Ingress))
		)
			return current;
		const currentServiceSpec =
			kind === "Service" ? (current as V1Service).spec : undefined;
		const secretFenceAnnotations =
			kind === "StatefulSet"
				? Object.fromEntries(
						value.secretRefs.flatMap((ref) => {
							const keys = [
								secretFenceAnnotation(ref.name),
								secretUidAnnotation(ref.name),
							];
							return keys.flatMap((key) => {
								const annotation = current.metadata?.annotations?.[key];
								return annotation === undefined ? [] : [[key, annotation]];
							});
						}),
					)
				: {};
		const next = {
			...(kind === "ServiceAccount" ? {} : current),
			...object,
			metadata:
				kind === "Ingress"
					? {
							...object.metadata,
							resourceVersion: current.metadata?.resourceVersion,
							uid: current.metadata?.uid,
						}
					: {
							...current.metadata,
							...object.metadata,
							annotations: {
								...object.metadata?.annotations,
								...secretFenceAnnotations,
							},
							resourceVersion: current.metadata?.resourceVersion,
							uid: current.metadata?.uid,
						},
		};
		if (kind === "Service")
			(next as V1Service).spec = {
				...(object as V1Service).spec,
				...(currentServiceSpec?.clusterIP === undefined
					? {}
					: { clusterIP: currentServiceSpec.clusterIP }),
				...(currentServiceSpec?.clusterIPs === undefined
					? {}
					: { clusterIPs: currentServiceSpec.clusterIPs }),
				...(currentServiceSpec?.ipFamilies === undefined
					? {}
					: { ipFamilies: currentServiceSpec.ipFamilies }),
				...(currentServiceSpec?.ipFamilyPolicy === undefined
					? {}
					: { ipFamilyPolicy: currentServiceSpec.ipFamilyPolicy }),
			};
		return client.replace(next);
	}
	const {
		remove,
		closeRoute,
		closeAgentAtFence,
		closeAgent,
		cleanupAgentAtFence,
		validateRecoveryCreation,
		recoveryManagementResources,
		recoveryCleanupIsClosed,
		statefulSet,
	} = createKubernetesWorkloadCleanupV1({
		client,
		own,
		desired,
		selector,
		serviceSpec,
	});

	async function observe(
		input: unknown,
		identity: { uid: string; generation: number },
		requestedRouteMode: RouteSelectorMode = "closed",
		secretBindingMode: "activation" | "required" = "required",
		closedRouteFence?: {
			readonly workloadRevision: number;
			readonly fence: number;
		},
		reconcileCertificateState = true,
	): Promise<WorkloadObservationV1> {
		const routeMode = policy.sigCoreSdkTrialImage
			? "closed"
			: requestedRouteMode;
		const value = desired(input);
		if (isMultiService(value))
			return multiService.observe(value, identity, reconcileCertificateState);
		if (!reconcileCertificateState) {
			const certificate = await hostnameCertificates.observe(value, false);
			if (certificate !== "ready")
				return routeMode === "open" ? "drifted" : "pending";
		}
		if (
			!options.connectionConsumerControl &&
			connectionInstallationRevision === null
		)
			return "unhealthy";
		if (
			closedRouteFence &&
			(routeMode !== "closed" ||
				closedRouteFence.workloadRevision < value.workloadRevision ||
				closedRouteFence.fence < value.fence)
		)
			return "drifted";
		// Closing an upgrade fences the business Service before replacing the old Pod.
		// Control observation still binds all serving resources to the verified deployment.
		const routeValue = closedRouteFence
			? desired({ ...value, ...closedRouteFence })
			: value;
		const current = await statefulSet(value);
		const injection = modelBindings(value);
		if (
			injection &&
			(current?.metadata?.annotations?.[modelFingerprintAnnotation] !==
				modelProjection?.fingerprint ||
				!matchesModelSecret(
					value,
					await client.read<V1Secret>("Secret", injection.secretName),
				))
		)
			return "drifted";
		if (
			!current ||
			current.metadata?.deletionTimestamp ||
			current.metadata?.uid !== identity.uid ||
			current.metadata.generation !== identity.generation ||
			current.metadata?.annotations?.[agentAnnotation] !== value.agentId ||
			current.metadata?.annotations?.[secretConfigRevisionAnnotation] !==
				String(value.configRevision) ||
			current.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
				String(value.fence) ||
			current.metadata.labels?.[revisionLabel] !==
				String(value.workloadRevision)
		)
			return "drifted";
		// A ready trial Agent keeps its original probe-only StatefulSet during drain.
		// Reuse its full observer only for the registered UID/generation and exact pin.
		const retained = policy.sigCoreRetainedSdkImage;
		if (
			retained &&
			current.spec?.template.spec?.containers.length === 2 &&
			matchesSigCoreSdkTrialBinding(
				retained,
				policy.imageRepository,
				templateBinding,
			)
		)
			return createKubernetesRuntimeAdapterV1({
				...options,
				policy: {
					...options.policy,
					sigCoreSdkTrialImage: retained,
					sigCoreRetainedSdkImage: undefined,
				},
			}).observe(
				input,
				identity,
				requestedRouteMode,
				secretBindingMode,
				closedRouteFence,
				reconcileCertificateState,
			);
		if (
			hasDriftedStatefulSetSpec(value, current.spec, placementRecord(current))
		)
			return "drifted";
		const name = workloadResourceNameV1(value.agentId);
		const serviceAccount = await client.read<V1ServiceAccount>(
			"ServiceAccount",
			name,
		);
		const network = await client.read<V1NetworkPolicy>("NetworkPolicy", name);
		if (
			(policy.nativeEgress || options.workspaceSnapshotProjection) &&
			hasAdditionalEgressPolicyV1(
				await client.list<V1NetworkPolicy>("NetworkPolicy", ""),
				networkPolicy(value),
			)
		)
			return "drifted";
		if (
			network?.metadata?.annotations?.[nativeEgressPolicyAnnotationV1] !==
			networkPolicy(value).metadata?.annotations?.[
				nativeEgressPolicyAnnotationV1
			]
		)
			return "drifted";
		const probe = await client.read<V1Service>("Service", `${name}-probe`);
		const service = await client.read<V1Service>("Service", name);
		const routeIngress = await client.read<V1Ingress>("Ingress", name);
		if (!serviceAccount || !network || !probe || !service) return "drifted";
		for (const claimName of persistentVolumeNames(value)) {
			const pvc = await client.read<V1PersistentVolumeClaim>(
				"PersistentVolumeClaim",
				claimName,
			);
			if (
				!pvc ||
				pvc.metadata?.deletionTimestamp ||
				!matchesPersistentVolumeClaimSpec(pvc.spec)
			)
				return "drifted";
			own(pvc, value.agentId, value.workloadRevision, value.fence);
			if (!hasCurrentMetadata(pvc, value)) return "drifted";
			if (
				claimName === workspaceSnapshotCacheNameV1(value.agentId) &&
				(!pvc.metadata?.uid ||
					current.metadata?.annotations?.[snapshotCacheUidAnnotation] !==
						pvc.metadata.uid)
			)
				return "drifted";
		}
		for (const ref of value.secretRefs) {
			const secret: V1Secret | null = options.archiveReadOnly
				? ((await client.readMetadata?.("Secret", ref.name)) ?? null)
				: await client.read<V1Secret>("Secret", ref.name);
			if (
				!secret ||
				(options.archiveReadOnly
					? !secret.metadata?.resourceVersion ||
						secret.metadata.namespace !== client.namespace ||
						secret.metadata.deletionTimestamp ||
						!isOwnedSecret(secret, value, ref)
					: !isLiveOwnedImmutableSecret(secret, value, ref))
			)
				return "drifted";
			try {
				own(secret, value.agentId, value.workloadRevision, value.fence);
			} catch {
				return "drifted";
			}
			const boundFence =
				current.metadata.annotations?.[secretFenceAnnotation(ref.name)];
			const boundUid =
				current.metadata.annotations?.[secretUidAnnotation(ref.name)];
			if (
				(secretBindingMode === "required" &&
					(boundFence === undefined || boundUid === undefined)) ||
				(boundFence === undefined) !== (boundUid === undefined) ||
				(boundFence !== undefined &&
					(!Number.isSafeInteger(Number(boundFence)) ||
						Number(boundFence) < 1 ||
						String(Number(boundFence)) !== boundFence)) ||
				(boundUid !== undefined &&
					(!boundUid || secret.metadata?.uid !== boundUid))
			)
				return "drifted";
		}
		for (const resource of [serviceAccount, network, probe, service]) {
			const binding = resource === service ? routeValue : value;
			own(resource, binding.agentId, binding.workloadRevision, binding.fence);
			if (!hasCurrentMetadata(resource, binding)) return "drifted";
		}
		if (
			[network, probe].some(
				(resource) => !hasSafeRoutingMetadata(value, resource),
			) ||
			!hasSafeRoutingMetadata(routeValue, service) ||
			(closedRouteFence &&
				service.metadata?.annotations?.[fingerprintAnnotation] !== "")
		)
			return "drifted";
		if (
			(routeMode === "closed" && routeIngress !== null) ||
			(routeMode === "open" &&
				(value.route.exposure === "internal-only"
					? routeIngress !== null
					: !routeIngress || !matchesIngress(routeIngress, ingress(value))))
		)
			return "drifted";
		if (routeIngress) {
			own(routeIngress, value.agentId, value.workloadRevision, value.fence);
			if (!hasCurrentMetadata(routeIngress, value)) return "drifted";
		}
		const podLabels = {
			[ownerLabel]: name,
			[revisionLabel]: String(value.workloadRevision),
		};
		if (
			!hasSafeServiceAccount(value, serviceAccount) ||
			!matchesNetworkPolicySpec(network.spec, networkPolicy(value).spec) ||
			!matchesServiceSpec(probe.spec, serviceSpec(value, podLabels)) ||
			!matchesServiceSpec(
				service.spec,
				serviceSpec(
					value,
					routeSelector(name, value.workloadRevision, routeMode),
				),
			) ||
			!hasSameStructure(probe.spec?.selector, {
				[ownerLabel]: name,
				[revisionLabel]: String(value.workloadRevision),
			}) ||
			!hasSameStructure(
				service.spec?.selector,
				routeSelector(name, value.workloadRevision, routeMode),
			)
		)
			return "drifted";
		const labelledPods = await client.list<V1Pod>(
			"Pod",
			selector(value.agentId),
		);
		if (
			routeMode === "closed" &&
			hasClosedSelectorCollision(labelledPods, name)
		)
			return "drifted";
		const ownedByExpectedWorkload = (pod: V1Pod) =>
			hasControllingWorkloadOwner(pod, current);
		// Services select labels, not ownerReferences. A foreign Pod matching the
		// current revision must not be hidden by the lifecycle ownership filter.
		if (
			labelledPods.some(
				(pod) =>
					!ownedByExpectedWorkload(pod) &&
					pod.metadata?.labels?.[revisionLabel] ===
						String(value.workloadRevision),
			)
		)
			return "drifted";
		if (reconcileCertificateState) {
			const certificate = await hostnameCertificates.observe(value);
			if (certificate !== "ready") return certificate;
		}
		const pods = labelledPods.filter(ownedByExpectedWorkload);
		if (pods.length !== 1) return "pending";
		const pod = pods[0];
		if (
			!pod ||
			pod.metadata?.deletionTimestamp ||
			!hasControllingWorkloadOwner(pod, current) ||
			pod.metadata?.labels?.[revisionLabel] !== String(value.workloadRevision)
		)
			return "pending";
		const expectedPodIdentity = {
			hostname: `${name}-0`,
			subdomain: name,
		};
		if (
			!hasSafePodMetadata(value, pod.metadata, { pod, workload: current }) ||
			hasUnsafePodSpec(
				value,
				pod.spec,
				expectedPodIdentity,
				placementRecord(current),
			)
		)
			return "drifted";
		const container = pod.spec?.containers.find(
			(entry) => entry.name === "agent",
		);
		const refs =
			container?.envFrom?.map((entry) => entry.secretRef?.name).sort() ?? [];
		if (
			container?.image !== `${imageRepository}@${value.imageDigest}` ||
			!hasSameStructure(
				refs,
				environmentSecrets(value)
					.map((ref) => ref.name)
					.sort(),
			) ||
			pod.spec?.automountServiceAccountToken !== false
		)
			return "unhealthy";
		if (
			hasDriftedPodSpec(
				value,
				pod.spec,
				expectedPodIdentity,
				placementRecord(current),
			)
		)
			return "drifted";
		const snapshot = workspaceSnapshotPodObservationV1(
			pod,
			workspaceSnapshotWorkloadProjectionV1(
				value,
				options.workspaceSnapshotProjection,
			),
		);
		if (snapshot) {
			try {
				options.onWorkspaceSnapshot?.({ ...snapshot, agentId: value.agentId });
			} catch {
				/* Observations never alter reconciliation. */
			}
			if (snapshot.outcome === "failed") return "unhealthy";
		}
		if (
			options.workspaceSnapshotProjection &&
			snapshot?.outcome !== "completed"
		)
			return "pending";
		if (
			current.status?.observedGeneration !== identity.generation ||
			current.status.readyReplicas !== 1 ||
			!pod.status?.conditions?.some(
				(condition) =>
					condition.type === "Ready" && condition.status === "True",
			) ||
			!pod.status.podIP
		)
			return "pending";
		try {
			return (await options.probe({
				desired: value,
				// In-cluster plaintext (ADR-0020); authorization stays token + Grant.
				serviceOrigin: `http://${workloadResourceNameV1(value.agentId)}-probe.${policy.namespace}.svc:${value.service.port}`,
				...(pod.metadata?.uid ? { podUid: pod.metadata.uid } : {}),
				...(pod.metadata?.resourceVersion
					? { podResourceVersion: pod.metadata.resourceVersion }
					: {}),
			}))
				? "healthy"
				: "unhealthy";
		} catch (error) {
			// A probe that never answered differs from an unhealthy answer (#2046).
			return error instanceof WorkloadProbeIncompleteErrorV1
				? "unreachable"
				: "unhealthy";
		}
	}
	async function assertStandardTemplateSelector(input: unknown) {
		if (!modelProjection) return;
		const value = desired(input);
		const expected: V1EnvVar | undefined = workloadEnvironment(value).find(
			(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
		);
		const current = await statefulSet(value);
		const containers = current?.spec?.template.spec?.containers ?? [];
		if (
			!containers.some((container) =>
				container.image?.endsWith(`@${value.imageDigest}`),
			)
		)
			return;
		const entries =
			containers[0]?.env?.filter(
				(entry) => entry.name === "AGENT_INFRA_RUNTIME_DRIVER",
			) ?? [];
		if (
			containers.length !== (policy.sigCoreSdkTrialImage ? 2 : 1) ||
			containers[0]?.name !== "agent" ||
			entries.length !== 1 ||
			entries[0]?.value !== expected?.value ||
			entries[0]?.valueFrom !== undefined
		)
			throw new WorkloadKubernetesError("policy");
	}
	const adapter = {
		assertStandardTemplateSelector,
		capabilities: () =>
			({
				schemaVersion: 1,
				statefulSetApiVersion: "apps/v1",
				coreApiVersion: "v1",
				networkingApiVersion: "networking.k8s.io/v1",
				routeKind: "ingress",
				namespaceScoped: true,
			}) as const,
		closeRoute,
		closeAgent,
		observe,
		/** Adoption verifies the persisted creation, independently of readiness. */
		async observeRecoveryWorkload(
			input: unknown,
			identity: { uid: string; generation: number } | null,
			management?: { revision: number; fence: number },
		) {
			const value = desired(input);
			const managementValue = management
				? desired({
						...value,
						workloadRevision: management.revision,
						fence: management.fence,
					})
				: value;
			validateRecoveryCreation(managementValue, {
				revision: value.workloadRevision,
				fence: value.fence,
			});
			await recoveryManagementResources(managementValue);
			const current = await statefulSet(value);
			const pods = await client.list<V1Pod>("Pod", selector(value.agentId));
			if (!current) {
				if (pods.length) throw new WorkloadKubernetesError("conflict");
				return null;
			}
			if (!current.metadata?.uid || !current.metadata.resourceVersion)
				throw new WorkloadKubernetesError("conflict");
			const recoveryInvalid =
				!Number.isSafeInteger(current.metadata.generation) ||
				(current.metadata.generation ?? 0) < 1 ||
				current.metadata.deletionTimestamp ||
				(!hasCurrentMetadata(current, value) &&
					(!management || !hasRecoveryMetadata(current, value))) ||
				hasDriftedImmutableStatefulSetSpec(value, current.spec) ||
				(!canResumeScaledDownStatefulSet(
					value,
					current.spec,
					placementRecord(current),
				) &&
					hasDriftedStatefulSetSpec(
						value,
						{
							...normalizeStatefulSetSpecRevision(
								current.spec,
								value.workloadRevision,
							),
							replicas: value.replicas,
						} as V1StatefulSet["spec"],
						placementRecord(current),
					)) ||
				(identity &&
					(!identity.uid ||
						!Number.isSafeInteger(identity.generation) ||
						identity.generation < 1 ||
						current.metadata.uid !== identity.uid ||
						(current.metadata.generation ?? 0) < identity.generation)) ||
				pods.some((pod) => !hasControllingWorkloadOwner(pod, current));
			if (recoveryInvalid) throw new WorkloadKubernetesError("conflict");
			return {
				uid: current.metadata.uid,
				generation: current.metadata.generation ?? 1,
			};
		},
		async removeRecoveryWorkload(
			input: unknown,
			identity: { uid: string; generation: number } | null,
			creation: { revision: number; fence: number },
		) {
			const value = desired(input);
			validateRecoveryCreation(value, creation);
			if (!(await recoveryCleanupIsClosed(value))) return false;
			const name = workloadResourceNameV1(value.agentId);
			const current = await client.read<V1StatefulSet>("StatefulSet", name);
			if (current) {
				// The persisted recovery creation may predate a newer management fence;
				// ownership accepts both while the exact creation labels below protect deletion.
				const ownershipRevision = Math.max(
					value.workloadRevision,
					creation.revision,
				);
				const ownershipFence = Math.max(value.fence, creation.fence);
				own(current, value.agentId, ownershipRevision, ownershipFence);
				if (
					!identity?.uid ||
					!Number.isSafeInteger(identity.generation) ||
					identity.generation < 1 ||
					current.metadata?.uid !== identity.uid ||
					!current.metadata.resourceVersion ||
					current.metadata.labels?.[revisionLabel] !==
						String(creation.revision) ||
					current.metadata.annotations?.["agent-infra.agora.io/fence"] !==
						String(creation.fence) ||
					!Number.isSafeInteger(current.metadata.generation) ||
					(current.metadata.generation ?? 0) < identity.generation ||
					hasDriftedImmutableStatefulSetSpec(value, current.spec) ||
					(current.spec?.persistentVolumeClaimRetentionPolicy?.whenDeleted ??
						"Retain") !== "Retain" ||
					(current.spec?.persistentVolumeClaimRetentionPolicy?.whenScaled ??
						"Retain") !== "Retain"
				)
					return false;
				const pods = await client.list<V1Pod>("Pod", selector(value.agentId));
				if (pods.some((pod) => !hasControllingWorkloadOwner(pod, current)))
					return false;
				// The client sends both the observed UID and resourceVersion as
				// Kubernetes deletion preconditions; PVCs are never deleted here.
				await client.delete(current);
			}
			return (
				(await client.read("StatefulSet", name)) === null &&
				(await client.list("Pod", selector(value.agentId))).length === 0
			);
		},
		async removeRecoverySecret(
			input: unknown,
			reference: AgentWorkloadDesiredV1["secretRefs"][number],
			secretUid: string,
			creation: { revision: number; fence: number },
		) {
			const value = desired(input);
			validateRecoveryCreation(value, creation);
			if (
				!value.secretRefs.some((ref) => hasSameStructure(ref, reference)) ||
				!secretUid
			)
				throw new WorkloadKubernetesError("policy");
			if (!(await recoveryCleanupIsClosed(value))) return false;
			if (
				await client.read("StatefulSet", workloadResourceNameV1(value.agentId))
			)
				return false;
			if ((await client.list("Pod", selector(value.agentId))).length)
				return false;
			const secret = await client.read<V1Secret>("Secret", reference.name);
			if (!secret) return true;
			own(secret, value.agentId, value.workloadRevision, value.fence);
			if (
				secret.metadata?.uid !== secretUid ||
				!secret.metadata.resourceVersion ||
				secret.metadata.labels?.[revisionLabel] !== String(creation.revision) ||
				secret.metadata.annotations?.["agent-infra.agora.io/fence"] !==
					String(creation.fence) ||
				!isLiveOwnedImmutableSecret(secret, value, reference)
			)
				return false;
			await client.delete(secret);
			return (await client.read("Secret", reference.name)) === null;
		},
		async scaleDownAgent(
			agentId: string,
			workloadRevision: number,
			fence: number,
		): Promise<{ uid: string; generation: number } | "pending" | null> {
			const name = workloadResourceNameV1(agentId);
			const [current, ...existingResources] = await Promise.all([
				client.read<V1StatefulSet>("StatefulSet", name),
				client.read("PersistentVolumeClaim", `${name}-data`),
				client.read(
					"PersistentVolumeClaim",
					workspaceSnapshotCacheNameV1(agentId),
				),
				client.read("Service", name),
				client.read("Service", `${name}-probe`),
				client.read("ServiceAccount", name),
				client.read("NetworkPolicy", name),
				client.read("Ingress", name),
			]);
			for (const resource of [current, ...existingResources]) {
				if (resource) own(resource, agentId, workloadRevision, fence);
			}
			if (!current) {
				for (const claimName of [
					`${name}-data`,
					workspaceSnapshotCacheNameV1(agentId),
				]) {
					const pvc = await client.read<V1PersistentVolumeClaim>(
						"PersistentVolumeClaim",
						claimName,
					);
					if (!pvc) continue;
					own(pvc, agentId, workloadRevision, fence);
					if (
						pvc.metadata?.labels?.[revisionLabel] !==
							String(workloadRevision) ||
						pvc.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
							String(fence)
					)
						await client.replace({
							...pvc,
							metadata: {
								...pvc.metadata,
								labels: {
									...pvc.metadata?.labels,
									[revisionLabel]: String(workloadRevision),
								},
								annotations: {
									...pvc.metadata?.annotations,
									"agent-infra.agora.io/fence": String(fence),
									[fingerprintAnnotation]: "",
								},
							},
						});
				}
				return (await client.list("Pod", selector(agentId))).length
					? "pending"
					: null;
			}
			own(current, agentId, workloadRevision, fence);
			const needsScaleDown = current.spec?.replicas !== 0;
			const needsFence =
				current.metadata?.labels?.[revisionLabel] !==
					String(workloadRevision) ||
				current.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
					String(fence);
			const fenced =
				needsScaleDown || needsFence
					? await client.replace({
							...current,
							metadata: {
								...current.metadata,
								labels: {
									...current.metadata?.labels,
									[revisionLabel]: String(workloadRevision),
								},
								annotations: {
									...current.metadata?.annotations,
									"agent-infra.agora.io/fence": String(fence),
									[fingerprintAnnotation]: "",
								},
							},
							spec: { ...current.spec, replicas: 0 },
						} as V1StatefulSet)
					: current;
			if (needsScaleDown) return "pending";
			if ((await client.list("Pod", selector(agentId))).length)
				return "pending";
			return fenced.metadata?.uid
				? {
						uid: fenced.metadata.uid,
						generation: fenced.metadata.generation ?? 1,
					}
				: null;
		},
		async bindSecretFence(
			input: unknown,
			identity: { uid: string; generation: number },
			secretName: string,
			fence: number,
			expectedSecretUid: string,
		) {
			const value = desired(input);
			const current = await statefulSet(value);
			const ref = value.secretRefs.find(
				(candidate) => candidate.name === secretName,
			);
			if (
				!current ||
				current.metadata?.uid !== identity.uid ||
				current.metadata.generation !== identity.generation ||
				!ref ||
				!Number.isSafeInteger(fence) ||
				fence < 1 ||
				!expectedSecretUid
			)
				throw new WorkloadKubernetesError("conflict");
			const secret = await client.read<V1Secret>("Secret", secretName);
			if (
				!secret ||
				secret.metadata?.uid !== expectedSecretUid ||
				!isLiveOwnedImmutableSecret(secret, value, ref)
			)
				throw new WorkloadKubernetesError("conflict");
			own(secret, value.agentId, value.workloadRevision, value.fence);
			const fenceKey = secretFenceAnnotation(secretName);
			const uidKey = secretUidAnnotation(secretName);
			const storedFence = current.metadata.annotations?.[fenceKey];
			const storedUid = current.metadata.annotations?.[uidKey];
			if (storedFence !== undefined) {
				const parsedFence = Number(storedFence);
				if (
					!Number.isSafeInteger(parsedFence) ||
					parsedFence < 1 ||
					parsedFence > fence
				)
					throw new WorkloadKubernetesError("conflict");
			}
			if (storedUid !== undefined && storedUid !== expectedSecretUid)
				throw new WorkloadKubernetesError("conflict");
			if (
				current.metadata.annotations?.[fenceKey] === String(fence) &&
				current.metadata.annotations?.[uidKey] === expectedSecretUid &&
				current.metadata.labels?.[revisionLabel] ===
					String(value.workloadRevision) &&
				current.metadata.annotations?.["agent-infra.agora.io/fence"] ===
					String(value.fence)
			)
				return;
			await client.replace({
				...current,
				metadata: {
					...current.metadata,
					labels: {
						...current.metadata.labels,
						[revisionLabel]: String(value.workloadRevision),
					},
					annotations: {
						...current.metadata.annotations,
						"agent-infra.agora.io/fence": String(value.fence),
						[fenceKey]: String(fence),
						[uidKey]: expectedSecretUid,
					},
				},
			});
		},
		async observeSecretFence(
			input: unknown,
			identity: { uid: string; generation: number },
			secretName: string,
			fence: number,
		) {
			const value = desired(input);
			const current = await statefulSet(value);
			const fenceKey = secretFenceAnnotation(secretName);
			const uidKey = secretUidAnnotation(secretName);
			const expectedSecretUid = current?.metadata?.annotations?.[uidKey];
			const ref = value.secretRefs.find(
				(candidate) => candidate.name === secretName,
			);
			const secret = ref
				? await client.read<V1Secret>("Secret", secretName)
				: null;
			return (
				current?.metadata?.annotations?.[fenceKey] === String(fence) &&
				Boolean(
					expectedSecretUid &&
						secret?.metadata?.uid === expectedSecretUid &&
						ref &&
						isLiveOwnedImmutableSecret(secret, value, ref),
				) &&
				(await observe(value, identity, "closed", "activation")) === "healthy"
			);
		},
		async observeActiveImmutableSecret(
			input: unknown,
			ref: AgentWorkloadDesiredV1["secretRefs"][number],
			activationFence: SecretActivationFenceV1,
		): Promise<boolean> {
			const value = desired(input);
			if (
				!value.secretRefs.some(
					(candidate) =>
						candidate.agentId === ref.agentId &&
						candidate.secretId === ref.secretId &&
						candidate.secretVersion === ref.secretVersion &&
						candidate.configRevision === ref.configRevision &&
						candidate.ownerType === ref.ownerType &&
						candidate.ownerId === ref.ownerId &&
						candidate.wrappingKeyVersion === ref.wrappingKeyVersion &&
						candidate.name === ref.name,
				) ||
				activationFence.agentId !== ref.agentId ||
				activationFence.secretId !== ref.secretId ||
				activationFence.secretVersion !== ref.secretVersion ||
				activationFence.configRevision !== ref.configRevision ||
				activationFence.kubernetesSecretName !== ref.name
			)
				return false;
			const current = await client.read<V1StatefulSet>(
				"StatefulSet",
				workloadResourceNameV1(value.agentId),
			);
			const fenceKey = secretFenceAnnotation(ref.name);
			const uidKey = secretUidAnnotation(ref.name);
			const expectedSecretUid = current?.metadata?.annotations?.[uidKey];
			if (
				!current ||
				current.metadata?.uid !== activationFence.workloadUid ||
				!Number.isSafeInteger(current.metadata.generation) ||
				(current.metadata.generation ?? 0) <
					activationFence.workloadGeneration ||
				current.metadata?.annotations?.[fenceKey] !==
					String(activationFence.fence) ||
				!expectedSecretUid
			)
				return false;
			try {
				own(current, value.agentId, value.workloadRevision, value.fence);
			} catch {
				return false;
			}
			const secret = await client.read<V1Secret>("Secret", ref.name);
			return Boolean(
				secret?.metadata?.uid === expectedSecretUid &&
					isLiveOwnedImmutableSecret(secret, value, ref),
			);
		},
		async applyImmutableSecret(
			input: unknown,
			name: string,
			key: string,
			plaintext: Uint8Array,
			activationFence?: SecretActivationFenceV1,
		) {
			const value = desired(input);
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
				throw new WorkloadKubernetesError("policy");
			const ref = value.secretRefs.find((entry) => entry.name === name);
			if (!ref) throw new WorkloadKubernetesError("policy");
			let activeBinding:
				| {
						readonly workload: V1StatefulSet;
						readonly uidKey: string;
				  }
				| undefined;
			if (activationFence) {
				if (
					activationFence.schemaVersion !== 1 ||
					typeof activationFence.workloadUid !== "string" ||
					!activationFence.workloadUid ||
					!Number.isSafeInteger(activationFence.workloadGeneration) ||
					activationFence.workloadGeneration < 1 ||
					!Number.isSafeInteger(activationFence.fence) ||
					activationFence.fence < 1 ||
					activationFence.agentId !== ref.agentId ||
					activationFence.secretId !== ref.secretId ||
					activationFence.secretVersion !== ref.secretVersion ||
					activationFence.configRevision !== ref.configRevision ||
					activationFence.kubernetesSecretName !== ref.name
				)
					throw new WorkloadKubernetesError("conflict");
				const workload = await statefulSet(value);
				const fenceKey = secretFenceAnnotation(ref.name);
				const uidKey = secretUidAnnotation(ref.name);
				const storedUid = workload?.metadata?.annotations?.[uidKey];
				if (
					!workload ||
					workload.metadata?.uid !== activationFence.workloadUid ||
					!workload.metadata.resourceVersion ||
					!Number.isSafeInteger(workload.metadata.generation) ||
					(workload.metadata.generation ?? 0) <
						activationFence.workloadGeneration ||
					workload.metadata.annotations?.[fenceKey] !==
						String(activationFence.fence) ||
					storedUid === ""
				)
					throw new WorkloadKubernetesError("conflict");
				activeBinding = { workload, uidKey };
			}
			const body: V1Secret = {
				apiVersion: "v1",
				kind: "Secret",
				metadata: {
					...metadata(value, ref.name),
					annotations: {
						...metadata(value, ref.name).annotations,
						[secretIdAnnotation]: ref.secretId,
						[secretVersionAnnotation]: String(ref.secretVersion),
						[secretConfigRevisionAnnotation]: String(ref.configRevision),
					},
				},
				immutable: true,
				type: "Opaque",
				data: { [key]: Buffer.from(plaintext).toString("base64") },
			};
			const bindActiveSecretUid = async (secretUid: string) => {
				if (!activeBinding) return;
				const live = await client.read<V1Secret>("Secret", ref.name);
				if (
					live?.metadata?.uid !== secretUid ||
					!isLiveOwnedImmutableSecret(live, value, ref) ||
					!hasSameStructure(live.data, body.data)
				)
					throw new WorkloadKubernetesError("conflict");
				own(live, value.agentId, value.workloadRevision, value.fence);
				if (
					activeBinding.workload.metadata?.annotations?.[
						activeBinding.uidKey
					] === secretUid
				)
					return;
				await client.replace({
					...activeBinding.workload,
					metadata: {
						...activeBinding.workload.metadata,
						annotations: {
							...activeBinding.workload.metadata?.annotations,
							[activeBinding.uidKey]: secretUid,
						},
					},
				});
			};
			const existing = await client.read<V1Secret>("Secret", ref.name);
			if (!existing) {
				const created = await client.create(body);
				const live = created.metadata?.uid
					? created
					: await client.read<V1Secret>("Secret", ref.name);
				if (
					!live?.metadata?.uid ||
					!isLiveOwnedImmutableSecret(live, value, ref) ||
					!hasSameStructure(live.data, body.data)
				)
					throw new WorkloadKubernetesError("conflict");
				await bindActiveSecretUid(live.metadata.uid);
				return live.metadata.uid;
			}
			if (
				!isLiveOwnedImmutableSecret(existing, value, ref) ||
				!hasSameStructure(existing.data, body.data)
			)
				throw new WorkloadKubernetesError("conflict");
			own(existing, value.agentId, value.workloadRevision, value.fence);
			const live =
				existing.metadata?.labels?.[revisionLabel] !==
					String(value.workloadRevision) ||
				existing.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
					String(value.fence)
					? await client.replace({
							...existing,
							metadata: {
								...existing.metadata,
								labels: {
									...existing.metadata?.labels,
									[revisionLabel]: String(value.workloadRevision),
								},
								annotations: {
									...existing.metadata?.annotations,
									"agent-infra.agora.io/fence": String(value.fence),
								},
							},
						})
					: existing;
			if (!live.metadata?.uid) throw new WorkloadKubernetesError("conflict");
			await bindActiveSecretUid(live.metadata.uid);
			return live.metadata.uid;
		},
		async apply(
			input: unknown,
			recovery = false,
			workspaceAdoption?: { readonly volumeUid?: string },
		): Promise<{ uid: string; generation: number } | "pending" | null> {
			const value = desired(input);
			if (
				value.replicas !== 0 &&
				policy.sigCoreSdkTrialImage &&
				(isMultiService(value) ||
					modelProjection?.schemaVersion !== 4 ||
					!matchesSigCoreSdkTrialBinding(
						policy.sigCoreSdkTrialImage,
						imageRepository,
						standardTemplateBinding,
					) ||
					value.imageDigest !== standardTemplateBinding?.imageDigest ||
					!policy.runtimeAuth ||
					Object.keys(value.env).some((name) =>
						name.startsWith("AGENT_INFRA_RUNTIME_"),
					))
			)
				throw new WorkloadKubernetesError("policy");
			if (policy.hostnameRoutes?.agentIds.includes(value.agentId))
				await hostnameCertificates.preflight(value);
			if (recovery && (isMultiService(value) || value.replicas !== 1))
				throw new WorkloadKubernetesError("policy");
			const connection = connectionFor(value.agentId);
			const skillBinding = skillHubRuntimeBindingV1(value);
			if (
				skillBinding &&
				value.skillDeliveryImage &&
				value.replicas !== 0 &&
				!(await readSkillHubDeliveryV1(client, skillBinding))
			)
				throw new WorkloadKubernetesError("unavailable");
			if (isMultiService(value)) {
				const applied = await multiService.apply(value);
				if (applied === "pending" || applied === null) return applied;
				return { uid: applied.uid, generation: applied.generation as number };
			}
			if (options.connectionConsumerControl && value.replicas !== 0)
				throw new WorkloadKubernetesError("policy");
			if (
				value.replicas !== 0 &&
				(runtimeConnectionConsumerSnapshotForAgentV1(
					policy.connectionConsumerSnapshot,
					policy.connectionConsumerSnapshotsByAgent,
					value.agentId,
				) === null ||
					runtimeConnectionInstallationRevisionForAgentV1(
						connectionInstallationRevision,
						policy.connectionInstallationRevisionsByAgent,
						value.agentId,
					) === null)
			) {
				const unconfigured = runtimeConnectionUnconfiguredForAgentV1(
					policy.connectionConsumerSnapshotsByAgent,
					policy.connectionInstallationRevisionsByAgent,
					value.agentId,
					runtimeConnectionInstallationOAuthPublicationForAgentV1(
						policy.connectionInstallationOAuthPublication,
						policy.connectionInstallationOAuthPublicationsByAgent,
						value.agentId,
					),
				);
				if (
					!unconfigured ||
					policy.connectionConsumerSnapshot === null ||
					connectionInstallationRevision === null ||
					(!(await options.connectionUnconfiguredCurrent?.(value.agentId)) &&
						!(await options.connectionManualCurrent?.(value.agentId)))
				)
					throw new WorkloadKubernetesError("policy");
			}
			if (
				value.replicas !== 0 &&
				options.connectionDeliveryCurrent &&
				typeof runtimeConnectionConsumerSnapshotForAgentV1(
					policy.connectionConsumerSnapshot,
					policy.connectionConsumerSnapshotsByAgent,
					value.agentId,
				) === "string"
			) {
				let current: boolean;
				try {
					current = await options.connectionDeliveryCurrent(value.agentId);
				} catch {
					throw new WorkloadKubernetesError("unavailable");
				}
				if (!current) throw new WorkloadKubernetesError("policy");
			}
			if (value.replicas !== 0) await assertStandardTemplateSelector(value);
			if (
				(policy.nativeEgress || options.workspaceSnapshotProjection) &&
				value.replicas !== 0 &&
				hasAdditionalEgressPolicyV1(
					await client.list<V1NetworkPolicy>("NetworkPolicy", ""),
					networkPolicy(value),
				)
			)
				throw new WorkloadKubernetesError("policy");
			const name = workloadResourceNameV1(value.agentId);
			const current = await statefulSet(value);
			if (recovery && current) assertRecoveryWorkload(current, value);
			// Reject stale work before any partial creation or scale-down. Per-write
			// ownership and resourceVersion checks still protect subsequent races.
			const existingPvc = value.persistentVolume
				? await client.read<V1PersistentVolumeClaim>(
						"PersistentVolumeClaim",
						value.persistentVolume.name,
					)
				: null;
			if (
				!value.persistentVolume &&
				current?.spec?.template.spec?.volumes?.some(
					(volume) =>
						volume.persistentVolumeClaim?.claimName === `${name}-data`,
				)
			) {
				if (
					!workspaceAdoption ||
					recovery ||
					value.expectedWorkload.state !== "present" ||
					current.metadata?.uid !== value.expectedWorkload.workloadUid
				)
					throw new WorkloadKubernetesError("conflict");
				const retained = await client.read(
					"PersistentVolumeClaim",
					`${name}-data`,
				);
				if (retained) {
					own(retained, value.agentId, value.workloadRevision, value.fence);
					if (
						!retained.metadata?.uid ||
						retained.metadata.deletionTimestamp ||
						(workspaceAdoption.volumeUid &&
							retained.metadata.uid !== workspaceAdoption.volumeUid)
					)
						throw new WorkloadKubernetesError("conflict");
				}
			}
			const existingResources = await Promise.all([
				client.read("Service", name),
				client.read("Service", `${name}-probe`),
				client.read("ServiceAccount", name),
				client.read("NetworkPolicy", name),
				client.read(
					"PersistentVolumeClaim",
					workspaceSnapshotCacheNameV1(value.agentId),
				),
			]);
			for (const resource of [current, existingPvc, ...existingResources]) {
				if (!resource) continue;
				own(resource, value.agentId, value.workloadRevision, value.fence);
				if (
					resource.kind === "NetworkPolicy" &&
					resource.metadata?.annotations?.[nativeEgressPolicyAnnotationV1] !==
						networkPolicy(value).metadata?.annotations?.[
							nativeEgressPolicyAnnotationV1
						]
				)
					throw new WorkloadKubernetesError("conflict");
				if (resource.metadata?.deletionTimestamp)
					throw new WorkloadKubernetesError("conflict");
				if (
					resource.kind === "PersistentVolumeClaim" &&
					persistentVolumeNames(value).includes(
						resource.metadata?.name ?? "",
					) &&
					!matchesPersistentVolumeClaimSpec(
						(resource as V1PersistentVolumeClaim).spec,
					)
				)
					throw new WorkloadKubernetesError("conflict");
			}
			if (current && hasDriftedImmutableStatefulSetSpec(value, current.spec))
				throw new WorkloadKubernetesError("conflict");
			// Spec §10.1: only a formal management command (new fence) adopts a changed
			// deployment placement; drift repair advances only the reconciliation revision.
			// The fence of the last full write is read from its desired record, which the
			// lifecycle scale-down step preserves (it rewrites only the fence annotation).
			// Decided before any write, so an unconfirmable record fails closed in place.
			let writtenFence: unknown;
			try {
				writtenFence = JSON.parse(
					current?.metadata?.annotations?.[desiredAnnotation] ?? "null",
				)?.fence;
			} catch {
				writtenFence = undefined;
			}
			const placement =
				value.replicas === 0
					? undefined
					: effectiveAgentWorkloadPlacementV1(
							policy.agentWorkloadPlacement,
							current,
							writtenFence === value.fence,
						);
			if (
				placement?.compute === "acs" &&
				(templateBinding?.driver !== "codex" ||
					templateBinding.transport !== "paseo-sdk-pod")
			)
				throw new WorkloadKubernetesError("policy");
			if (existingPvc && !matchesPersistentVolumeClaimSpec(existingPvc.spec))
				throw new WorkloadKubernetesError("conflict");
			const existingCache = existingResources.at(-1);
			const retainedCacheUid =
				existingPvc?.metadata?.annotations?.[snapshotCacheUidAnnotation];
			if (
				persistentVolumeNames(value).includes(
					workspaceSnapshotCacheNameV1(value.agentId),
				) &&
				retainedCacheUid !== undefined &&
				retainedCacheUid !== existingCache?.metadata?.uid
			)
				throw new WorkloadKubernetesError("conflict");
			if (
				current?.spec?.template.spec?.volumes?.some(
					(volume) =>
						volume.persistentVolumeClaim?.claimName ===
						workspaceSnapshotCacheNameV1(value.agentId),
				) &&
				(!existingCache?.metadata?.uid ||
					current.metadata?.annotations?.[snapshotCacheUidAnnotation] !==
						existingCache.metadata.uid)
			)
				throw new WorkloadKubernetesError("conflict");
			if (policy.hostnameRoutes?.agentIds.includes(value.agentId))
				await hostnameCertificates.prepare(value);
			if (!current && value.replicas === 0) {
				const pvc = existingPvc;
				if (pvc) {
					own(pvc, value.agentId, value.workloadRevision, value.fence);
					if (
						pvc.metadata?.labels?.[revisionLabel] !==
							String(value.workloadRevision) ||
						pvc.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
							String(value.fence)
					)
						await client.replace({
							...pvc,
							metadata: {
								...pvc.metadata,
								labels: {
									...pvc.metadata?.labels,
									[revisionLabel]: String(value.workloadRevision),
								},
								annotations: {
									...pvc.metadata?.annotations,
									"agent-infra.agora.io/fence": String(value.fence),
									[fingerprintAnnotation]: "",
								},
							},
						});
				}
				return null;
			}
			const pods = await client.list<V1Pod>("Pod", selector(value.agentId));
			if (hasClosedSelectorCollision(pods, name)) {
				await remove("Service", name, value);
				return "pending";
			}
			const ownedPods = current?.metadata?.uid
				? pods.filter((pod) => hasControllingWorkloadOwner(pod, current))
				: [];
			const driftedOwnedPod =
				value.replicas !== 0 &&
				current &&
				pods.some(
					(pod) =>
						hasControllingWorkloadOwner(pod, current) &&
						(!hasSafePodMetadata(value, pod.metadata, {
							pod,
							workload: current,
						}) ||
							hasDriftedPodSpec(
								value,
								pod.spec,
								{
									hostname: `${name}-0`,
									subdomain: name,
								},
								placementRecord(current),
							)),
				);
			const changing =
				current &&
				current.spec?.template.metadata?.labels?.[revisionLabel] !==
					String(value.workloadRevision);
			if (
				!recovery &&
				current &&
				(changing || driftedOwnedPod || value.replicas === 0) &&
				(current.spec?.replicas !== 0 || ownedPods.length > 0)
			) {
				if (
					current.spec?.replicas !== 0 ||
					current.metadata?.labels?.[revisionLabel] !==
						String(value.workloadRevision) ||
					current.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
						String(value.fence)
				)
					await client.replace({
						...current,
						metadata: {
							...current.metadata,
							labels: {
								...current.metadata?.labels,
								[revisionLabel]: String(value.workloadRevision),
							},
							annotations: {
								...current.metadata?.annotations,
								"agent-infra.agora.io/fence": String(value.fence),
								[fingerprintAnnotation]: "",
							},
						},
						spec: { ...current.spec, replicas: 0 },
					} as V1StatefulSet);
				return "pending";
			}
			if (value.replicas === 0) {
				const fenced =
					current &&
					(current.metadata?.labels?.[revisionLabel] !==
						String(value.workloadRevision) ||
						current.metadata?.annotations?.["agent-infra.agora.io/fence"] !==
							String(value.fence))
						? await client.replace({
								...current,
								metadata: {
									...current.metadata,
									labels: {
										...current.metadata?.labels,
										[revisionLabel]: String(value.workloadRevision),
									},
									annotations: {
										...current.metadata?.annotations,
										"agent-infra.agora.io/fence": String(value.fence),
										[fingerprintAnnotation]: "",
									},
								},
							} as V1StatefulSet)
						: current;
				return fenced?.metadata?.uid
					? {
							uid: fenced.metadata.uid,
							generation: fenced.metadata.generation ?? 1,
						}
					: null;
			}
			const podLabels = {
				[ownerLabel]: name,
				[revisionLabel]: String(value.workloadRevision),
			};

			const service: V1Service = {
				apiVersion: "v1",
				kind: "Service",
				metadata: metadata(value),
				spec: serviceSpec(value, {
					[ownerLabel]: name,
					[revisionLabel]: "closed",
				}),
			};
			await put(service, value);
			await put<V1Service>(
				{
					apiVersion: "v1",
					kind: "Service",
					metadata: metadata(value, `${name}-probe`),
					spec: serviceSpec(value, podLabels),
				},
				value,
			);
			await put<V1ServiceAccount>(
				{
					apiVersion: "v1",
					kind: "ServiceAccount",
					metadata: metadata(value),
					automountServiceAccountToken: false,
				},
				value,
			);
			let snapshotCacheUid: string | undefined;
			for (const claimName of persistentVolumeNames(value)) {
				const claim = await ensurePersistentVolume(value, claimName);
				if (claimName === workspaceSnapshotCacheNameV1(value.agentId)) {
					if (!claim.metadata?.uid)
						throw new WorkloadKubernetesError("unavailable");
					snapshotCacheUid = claim.metadata.uid;
				}
			}
			if (snapshotCacheUid && value.persistentVolume) {
				const data = await client.read<V1PersistentVolumeClaim>(
					"PersistentVolumeClaim",
					value.persistentVolume.name,
				);
				if (!data) throw new WorkloadKubernetesError("unavailable");
				own(data, value.agentId, value.workloadRevision, value.fence);
				const retained =
					data.metadata?.annotations?.[snapshotCacheUidAnnotation];
				if (retained !== undefined && retained !== snapshotCacheUid)
					throw new WorkloadKubernetesError("conflict");
				if (retained === undefined)
					await client.replace({
						...data,
						metadata: {
							...data.metadata,
							annotations: {
								...data.metadata?.annotations,
								[snapshotCacheUidAnnotation]: snapshotCacheUid,
							},
						},
					});
			}
			await put(networkPolicy(value), value);
			const injection = modelBindings(value);
			if (injection) {
				const existing = await client.read<V1Secret>(
					"Secret",
					injection.secretName,
				);
				if (existing && !matchesModelSecret(value, existing))
					throw new WorkloadKubernetesError("conflict");
				await put<V1Secret>(
					{
						apiVersion: "v1",
						kind: "Secret",
						metadata: metadata(value, injection.secretName),
						immutable: true,
						type: "Opaque",
						data: {
							configuration: Buffer.from(injection.configuration).toString(
								"base64",
							),
						},
					},
					value,
				);
				if (
					!matchesModelSecret(
						value,
						await client.read<V1Secret>("Secret", injection.secretName),
					)
				)
					throw new WorkloadKubernetesError("conflict");
			}
			const workload: V1StatefulSet = {
				apiVersion: "apps/v1",
				kind: "StatefulSet",
				metadata: {
					...metadata(value),
					annotations: {
						...metadata(value).annotations,
						[desiredAnnotation]: JSON.stringify(value),
						...agentWorkloadPlacementRecordV1(placement),
						...(snapshotCacheUid
							? { [snapshotCacheUidAnnotation]: snapshotCacheUid }
							: {}),
						...(modelProjection
							? { [modelFingerprintAnnotation]: modelProjection.fingerprint }
							: {}),
					},
				},
				spec: {
					serviceName: name,
					replicas: 1,
					selector: { matchLabels: { [ownerLabel]: name } },
					updateStrategy: { type: "RollingUpdate" },
					template: {
						metadata: {
							labels: {
								...podLabels,
								...acsPodMetadataV1(placement?.compute).labels,
							},
							...(Object.keys(connection.annotations).length === 0 &&
							placement?.compute !== "acs" &&
							!policy.sigCoreSdkTrialImage
								? {}
								: {
										annotations: {
											...connection.annotations,
											...acsPodMetadataV1(placement?.compute).annotations,
											...(policy.sigCoreSdkTrialImage
												? {
														[eciImageCacheMatchCountRequestAnnotation]: "2",
													}
												: {}),
										},
									}),
						},
						spec: workloadPodSpec(value, placement),
					},
				},
			};
			const skillProjection = skillHubDeliveryProjectionV1(
				skillBinding,
				value.skillDeliveryImage,
			);
			if (skillProjection && workload.spec?.template.spec)
				workload.spec.template.spec = applyWorkspaceSnapshotProjectionV1(
					workload.spec.template.spec,
					skillProjection,
				);
			const projection = workspaceSnapshotWorkloadProjectionV1(
				value,
				options.workspaceSnapshotProjection,
			);
			if (projection) {
				const snapshotOwner = await client.read<V1ServiceAccount>(
					"ServiceAccount",
					value.serviceAccount.name,
				);
				if (!snapshotOwner?.metadata?.uid)
					throw new WorkloadKubernetesError("unavailable");
				await writeWorkspaceSnapshotSecretV1(client, projection, {
					...metadata(value),
					ownerReferences: [
						{
							apiVersion: "v1",
							kind: "ServiceAccount",
							name: value.serviceAccount.name,
							uid: snapshotOwner.metadata.uid,
							controller: true,
							blockOwnerDeletion: false,
						},
					],
				});
				const workloadSpec = workload.spec;
				const podSpec = workloadSpec?.template?.spec;
				if (!podSpec) throw new WorkloadKubernetesError("policy");
				workloadSpec.template.spec = applyWorkspaceSnapshotProjectionV1(
					podSpec,
					projection,
				);
			}
			// Recovery can create or adopt an exact object; it never repairs an unbound UID.
			const applied = await put(
				workload,
				value,
				recovery,
				workspaceAdoption && !value.persistentVolume
					? current?.metadata?.uid
					: undefined,
			);
			if (!applied.metadata?.uid || !applied.metadata.generation)
				throw new WorkloadKubernetesError("unavailable");
			return {
				uid: applied.metadata.uid,
				generation: applied.metadata.generation,
			};
		},
		async promote(
			input: unknown,
			identity: { uid: string; generation: number },
			routeMode: RouteSelectorMode = "closed",
			reconcileCertificateState = true,
		) {
			const value = desired(input);
			if (isMultiService(value))
				return multiService.promote(value, reconcileCertificateState);
			if (!(await hostnameCertificates.ready(value, reconcileCertificateState)))
				throw new WorkloadKubernetesError("unavailable");
			if (
				(await observe(
					value,
					identity,
					routeMode,
					"required",
					undefined,
					reconcileCertificateState,
				)) !== "healthy"
			)
				throw new WorkloadKubernetesError("conflict");
			// Validation Pods are reachable only through the Worker probe Service.
			if (policy.sigCoreSdkTrialImage) return;
			const name = workloadResourceNameV1(value.agentId);
			if (value.route.exposure === "internal-only") {
				if (!(await remove("Ingress", name, value)))
					throw new WorkloadKubernetesError("unavailable");
			} else await put(ingress(value), value);
			await put<V1Service>(
				{
					apiVersion: "v1",
					kind: "Service",
					metadata: metadata(value),
					spec: serviceSpec(
						value,
						routeSelector(name, value.workloadRevision, "open"),
					),
				},
				value,
			);
		},
		async cleanupAgent(
			agentId: string,
			workloadRevision: number,
			fence: number,
			deleteNewVolume: boolean,
		) {
			return cleanupAgentAtFence(
				{ agentId, workloadRevision, fence },
				deleteNewVolume,
			);
		},
		/** Worker authorizes only a rejected candidate, never a retained verified projection. */
		async removeModelConfiguration(input: unknown): Promise<boolean> {
			const value = desired(input);
			const injection = modelBindings(value);
			if (!injection) return true;
			const secret = await client.read<V1Secret>(
				"Secret",
				injection.secretName,
			);
			if (!secret) return true;
			if (
				!matchesModelSecret(value, secret) ||
				secret.metadata?.annotations?.[secretConfigRevisionAnnotation] !==
					String(value.configRevision)
			)
				throw new WorkloadKubernetesError("conflict");
			if (!(await closeAgentAtFence(value))) return false;
			if (
				(await adapter.scaleDownAgent(
					value.agentId,
					value.workloadRevision,
					value.fence,
				)) === "pending"
			)
				return false;
			const current = await statefulSet(value);
			if (current) {
				if (current.spec?.replicas !== 0 || !current.spec.template.spec)
					return false;
				const next = structuredClone(current);
				const pod = next.spec?.template.spec;
				if (!pod) return false;
				for (const container of pod.containers) {
					container.env = container.env?.filter(
						(entry) =>
							!(
								container.name === "agent" &&
								entry.name === "AGENT_INFRA_RUNTIME_MODEL_CONFIG" &&
								entry.valueFrom?.secretKeyRef?.name === injection.secretName
							),
					);
				}
				// Any other reference is unexpected; do not reclaim material still in use.
				if (podReferencesSecret(pod, injection.secretName)) return false;
				if (!hasSameStructure(current.spec, next.spec))
					await client.replace(next);
			}
			const live = await statefulSet(value);
			if (
				(live &&
					(live.spec?.replicas !== 0 ||
						podReferencesSecret(
							live.spec?.template.spec,
							injection.secretName,
						))) ||
				(await client.list("Pod", selector(value.agentId))).length > 0
			)
				return false;
			// client.delete supplies UID/resourceVersion preconditions from the exact read above.
			await client.delete(secret);
			return (await client.read("Secret", injection.secretName)) === null;
		},
		async removeImmutableSecret(
			input: unknown,
			ref: AgentWorkloadDesiredV1["secretRefs"][number],
			activationFence?: SecretActivationFenceV1,
		): Promise<boolean> {
			const value = desired(input);
			if (
				!value.secretRefs.some(
					(candidate) =>
						candidate.agentId === ref.agentId &&
						candidate.secretId === ref.secretId &&
						candidate.secretVersion === ref.secretVersion &&
						candidate.configRevision === ref.configRevision &&
						candidate.ownerType === ref.ownerType &&
						candidate.ownerId === ref.ownerId &&
						candidate.wrappingKeyVersion === ref.wrappingKeyVersion &&
						candidate.name === ref.name,
				)
			)
				throw new WorkloadKubernetesError("policy");
			let expectedSecretUid: string | undefined;
			if (activationFence) {
				const current = await statefulSet(value);
				const fenceKey = secretFenceAnnotation(ref.name);
				const uidKey = secretUidAnnotation(ref.name);
				expectedSecretUid = current?.metadata?.annotations?.[uidKey];
				if (
					activationFence.agentId !== ref.agentId ||
					activationFence.secretId !== ref.secretId ||
					activationFence.secretVersion !== ref.secretVersion ||
					activationFence.configRevision !== ref.configRevision ||
					activationFence.kubernetesSecretName !== ref.name ||
					!current ||
					current.metadata?.uid !== activationFence.workloadUid ||
					!Number.isSafeInteger(current.metadata.generation) ||
					(current.metadata.generation ?? 0) <
						activationFence.workloadGeneration ||
					current.metadata.annotations?.[fenceKey] !==
						String(activationFence.fence) ||
					!expectedSecretUid
				)
					return false;
			}
			const secret = await client.read<V1Secret>("Secret", ref.name);
			if (!secret) return true;
			if (
				activationFence &&
				(secret.metadata?.uid !== expectedSecretUid ||
					!isLiveOwnedImmutableSecret(secret, value, ref))
			)
				return false;
			if (
				!isOwnedSecret(secret, value, ref) ||
				secret.immutable !== true ||
				secret.type !== "Opaque"
			)
				throw new WorkloadKubernetesError("policy");
			own(secret, value.agentId, value.workloadRevision, value.fence);
			await client.delete(secret);
			return (await client.read<V1Secret>("Secret", ref.name)) === null;
		},
	};
	return {
		...adapter,
		async reconcile(
			input: unknown,
			recovery = false,
			workspaceAdoption?: { readonly volumeUid?: string },
		) {
			const value = desired(input);
			const correlation = {
				schemaVersion: 1,
				requestId: value.requestId,
				traceId: value.traceId,
				agentId: value.agentId,
				configRevision: value.configRevision,
				workloadRevision: value.workloadRevision,
				fence: value.fence,
			};
			try {
				if (value.replicas === 0 && !(await closeRoute(value)))
					throw new WorkloadKubernetesError("unavailable");
				const identity = await adapter.apply(
					value,
					recovery,
					workspaceAdoption,
				);
				if (
					identity === null &&
					value.desiredState === "stopped" &&
					value.replicas === 0
				) {
					if (
						(await statefulSet(value)) ||
						(await client.list("Pod", selector(value.agentId))).length ||
						!(await closeRoute(value))
					)
						throw new WorkloadKubernetesError("unavailable");
					return validateKubernetesReconcileResultV1(value, {
						...correlation,
						status: "absent",
						replicas: 0,
						routeClosed: true,
					});
				}
				if (!identity || identity === "pending")
					throw new WorkloadKubernetesError("unavailable");
				const applied = {
					...correlation,
					imageDigest: value.imageDigest,
					workloadUid: identity.uid,
					observedGeneration: identity.generation,
					resourceProfileRef: value.resourceProfileRef,
					service: value.service,
					healthCheck: value.health,
					routeIntent: value.route,
					persistentVolume: value.persistentVolume,
					serviceAccount: value.serviceAccount,
					networkPolicy: value.networkPolicy,
					serviceRef: value.service.name,
					serviceAccountRef: value.serviceAccount.name,
					persistentVolumeRef: value.persistentVolume?.name ?? null,
					networkPolicyRef: workloadResourceNameV1(value.agentId),
					secretRefs: value.secretRefs,
					...(value.skills ? { skills: value.skills } : {}),
					...(value.skillDeliveryImage
						? { skillDeliveryImage: value.skillDeliveryImage }
						: {}),
					...(value.skillGenerationId
						? { skillGenerationId: value.skillGenerationId }
						: {}),
					state: value.replicas === 0 ? "scaled-down" : "applying",
					desiredReplicas: value.replicas,
					readyReplicas: 0,
					route: { state: "closed" },
					health: { state: "unknown" },
					cleanupState: "not-requested",
				};
				return validateKubernetesReconcileResultV1(value, {
					...correlation,
					status: "applied",
					workloadUid: identity.uid,
					workloadGeneration: identity.generation,
					applied,
				});
			} catch (error) {
				if (error instanceof WorkloadPreflightRejectedErrorV1) throw error;
				return validateKubernetesReconcileResultV1(value, {
					...correlation,
					status: "failed",
					error: {
						schemaVersion: 1,
						code: "KUBERNETES_APPLY_INCOMPLETE",
						message: "Kubernetes Workload did not fully converge",
						retryable: true,
						traceId: value.traceId,
					},
				});
			}
		},
		async switchRoute(
			input: unknown,
			routeMode: RouteSelectorMode = "closed",
			trustedDesired?: AgentWorkloadDesiredV1,
			reconcileCertificateState = true,
		) {
			const request = validateWorkloadRouteSwitchRequestV1(input);
			const correlation = {
				schemaVersion: 1,
				requestId: request.requestId,
				traceId: request.traceId,
				agentId: request.agentId,
				fence: request.fence,
				action: request.action,
			};
			const target =
				request.action === "promote"
					? request.candidateRoute
					: request.previousRoute;
			let routeValidated = false;
			try {
				if (policy.sigCoreSdkTrialImage)
					throw new WorkloadKubernetesError("policy");
				const current = await client.read<V1StatefulSet>(
					"StatefulSet",
					workloadResourceNameV1(request.agentId),
				);
				if (current)
					own(current, request.agentId, target.workloadRevision, request.fence);
				if (modelProjection && !trustedDesired)
					throw new WorkloadKubernetesError("policy");
				const value = desired(
					trustedDesired ??
						JSON.parse(
							current?.metadata?.annotations?.[desiredAnnotation] ?? "null",
						),
				);
				if (
					value.agentId !== request.agentId ||
					value.fence !== request.fence ||
					value.workloadRevision !== target.workloadRevision ||
					target.routeRef !== value.route.name
				)
					throw new WorkloadKubernetesError("conflict");
				routeValidated = true;
				if (
					(await observe(
						value,
						{
							uid: target.workloadUid,
							generation: target.workloadGeneration,
						},
						routeMode,
						"required",
						undefined,
						reconcileCertificateState,
					)) !== "healthy"
				)
					throw new WorkloadKubernetesError("conflict");
				await adapter.promote(
					value,
					{
						uid: target.workloadUid,
						generation: target.workloadGeneration,
					},
					routeMode,
					reconcileCertificateState,
				);
				const service = await client.read<V1Service>(
					"Service",
					value.service.name,
				);
				const routeIngress = await client.read<V1Ingress>(
					"Ingress",
					value.route.name,
				);
				const expectedSelector = routeSelector(
					workloadResourceNameV1(value.agentId),
					value.workloadRevision,
					"open",
				);
				const expectedMetadata = metadata(value);
				const expectedIngress = ingress(value);
				if (
					!service ||
					!hasSafeRoutingMetadata(value, service) ||
					!matchesServiceSpec(
						service?.spec,
						serviceSpec(value, expectedSelector),
					) ||
					(value.route.exposure === "internal-only"
						? routeIngress !== null
						: !routeIngress ||
							!hasSameStructure(
								routeIngress.metadata?.labels,
								expectedMetadata.labels,
							) ||
							!matchesIngress(routeIngress, expectedIngress))
				)
					throw new WorkloadKubernetesError("conflict");
				return validateWorkloadRouteSwitchResultV1(request, {
					...correlation,
					status: "completed",
					routedWorkloads: [target],
				});
			} catch {
				if (
					routeValidated &&
					!(await closeAgentAtFence({
						agentId: request.agentId,
						workloadRevision: target.workloadRevision,
						fence: request.fence,
					}))
				)
					throw new WorkloadKubernetesError("unavailable");
				return validateWorkloadRouteSwitchResultV1(request, {
					...correlation,
					status: "failed",
					routedWorkloads: [],
					error: {
						schemaVersion: 1,
						code: "KUBERNETES_ROUTE_SWITCH_FAILED",
						message: "Kubernetes route switch did not converge",
						retryable: true,
						traceId: request.traceId,
					},
				});
			}
		},
		async cleanup(input: unknown) {
			const request = WorkloadCleanupRequestV1Schema.parse(input);
			const removed = {
				route: false,
				workload: false,
				service: false,
				serviceAccount: false,
				networkPolicy: false,
				configuration: false,
				secrets: false,
				persistentVolume: false,
			};
			let routeClosed = false;
			try {
				const current = await client.read<V1StatefulSet>(
					"StatefulSet",
					workloadResourceNameV1(request.agentId),
				);
				if (
					current &&
					(current.metadata?.uid !== request.workloadUid ||
						current.metadata.generation !== request.workloadGeneration)
				)
					throw new WorkloadKubernetesError("conflict");
				const name = workloadResourceNameV1(request.agentId);
				const resources = await Promise.all([
					client.read("PersistentVolumeClaim", `${name}-data`),
					client.read("Service", name),
					client.read("Service", `${name}-probe`),
					client.read("ServiceAccount", name),
					client.read("NetworkPolicy", name),
					client.read("Ingress", name),
				]);
				for (const resource of [current, ...resources]) {
					if (resource)
						own(
							resource,
							request.agentId,
							request.workloadRevision,
							request.fence,
						);
				}
				routeClosed = await closeAgentAtFence(request);
				if (!routeClosed)
					return validateWorkloadCleanupResultV1(request, {
						...request,
						status: "in-progress",
						phase: "closing-route",
						routeClosed,
						removed,
					});
				const completed = await cleanupAgentAtFence(
					request,
					request.persistentVolumeIntent === "delete-new",
				);
				return validateWorkloadCleanupResultV1(
					request,
					completed
						? {
								...request,
								status: "completed",
								routeClosed,
								removed: {
									route: true,
									workload: true,
									service: true,
									serviceAccount: true,
									networkPolicy: true,
									configuration: true,
									secrets: false,
									persistentVolume:
										request.persistentVolumeIntent === "delete-new",
								},
							}
						: {
								...request,
								status: "in-progress",
								phase: "removing-resources",
								routeClosed,
								removed,
							},
				);
			} catch {
				return validateWorkloadCleanupResultV1(request, {
					...request,
					status: "failed",
					phase: routeClosed ? "removing-resources" : "closing-route",
					routeClosed,
					removed,
					error: {
						schemaVersion: 1,
						code: "KUBERNETES_CLEANUP_FAILED",
						message: "Kubernetes Workload cleanup did not complete",
						retryable: true,
						traceId: request.traceId,
					},
				});
			}
		},
	};
}
