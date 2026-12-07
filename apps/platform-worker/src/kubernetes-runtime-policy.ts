import {
	providerEvidenceEnv,
	providerImageEnv,
	selectProviderDeploymentBinding,
	supportsPaseoSessionBrowser,
} from "@agent-infra/agent-runtime";
import { runtimeSkillHubBindingEnvironmentNameV1 } from "@agent-infra/contracts/runtime";
import {
	type AgentWorkloadDesiredV1,
	validateAgentWorkloadDesiredV1,
} from "@agent-infra/contracts/workload";
import type {
	RuntimeModelProjectionV1,
	RuntimeModelProjectionV4,
	runtimeModelInjectionV1,
	runtimeModelInjectionV4,
	StandardTemplateModelBindingV1,
} from "@agent-infra/model-catalog";
import {
	type NetworkPolicyEgressRuleV1,
	type NetworkPolicyVariantV1,
	networkPolicySpecV1,
} from "@agent-infra/platform-core";
import type {
	KubernetesObject,
	V1Ingress,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
	V1PodSpec,
	V1Secret,
	V1Service,
	V1ServiceAccount,
	V1StatefulSet,
} from "@kubernetes/client-node";
import {
	type AgentWorkloadPlacementV1,
	agentWorkloadPodPlacementV1,
} from "./agent-workload-placement.js";
import {
	isRuntimeConnectionEnvironmentV1,
	runtimeConnectionConsumerProjectionV1,
	runtimeConnectionConsumerSnapshotForAgentV1,
	runtimeConnectionInstallationOAuthPublicationForAgentV1,
	runtimeConnectionInstallationRevisionForAgentV1,
} from "./connection-consumer-projection.js";
import { WorkloadKubernetesError } from "./kubernetes-client.js";
import type { KubernetesWorkloadPolicyV1 } from "./kubernetes-runtime-adapter.js";
import {
	agentAnnotation,
	agentContainerSecurityContext,
	agentPodSecurityContext,
	containsDesired,
	fingerprintAnnotation,
	hasSameStructure,
	ownerLabel,
	quantityRatio,
	revisionLabel,
	secretConfigRevisionAnnotation,
	secretIdAnnotation,
	secretVersionAnnotation,
	workloadImagePullSpecV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-comparison.js";
import { createKubernetesPodValidationV1 } from "./kubernetes-runtime-pod-validation.js";
import {
	skillHubRuntimeBindingV1,
	skillHubRuntimeDataSubPathV1,
	skillHubVolumeMountV1,
} from "./kubernetes-runtime-skill-mount.js";
import { addPiCompanion } from "./pi-pod.js";
import { runtimeTextOnlyEnv } from "./sig-core-sdk-trial.js";
import {
	nativeEgressPolicyAnnotationsV1,
	toClientNetworkPolicySpecV1,
	type workloadEgressRulesV1,
} from "./workload-network.js";
import {
	assertWorkloadPublicRouteV1,
	workloadPublicRouteEnvironmentV1,
	workloadPublicRouteV1,
} from "./workload-public-route.js";
import {
	codexContainerBoundaryEnvironmentV1,
	workloadRuntimeAuthEnvironmentV1,
} from "./workload-runtime-auth.js";
import type { WorkspaceSnapshotPodProjectionV1 } from "./workspace-snapshot-materializer.js";

export { createWorkloadInteractionOriginV1 } from "./workload-public-route.js";

function skillHubRuntimeEnvironmentV1(value: AgentWorkloadDesiredV1) {
	const binding = skillHubRuntimeBindingV1(value);
	return binding
		? {
				name: runtimeSkillHubBindingEnvironmentNameV1,
				value: JSON.stringify(binding),
			}
		: undefined;
}

export function createKubernetesWorkloadPolicyHelpersV1(dependencies: {
	readonly connectionConsumerControl?: boolean;
	readonly workspaceSnapshotProjection?: WorkspaceSnapshotPodProjectionV1;
	readonly policy: KubernetesWorkloadPolicyV1;
	/** Exact pull repository selected by the trusted standard-template binding. */
	readonly imageRepository: string;
	readonly modelProjection:
		| RuntimeModelProjectionV1
		| RuntimeModelProjectionV4
		| undefined;
	readonly standardTemplateBinding: StandardTemplateModelBindingV1 | undefined;
	readonly modelInjection:
		| ReturnType<typeof runtimeModelInjectionV1>
		| ReturnType<typeof runtimeModelInjectionV4>
		| undefined;
	readonly egress: ReturnType<typeof workloadEgressRulesV1>;
	/** Deployment-owned service token, retained in Worker memory only. */
	readonly containerBoundaryServiceToken?: string;
}) {
	const {
		policy,
		imageRepository,
		modelProjection,
		modelInjection,
		standardTemplateBinding,
		egress,
	} = dependencies;
	const templateBinding =
		standardTemplateBinding ?? modelProjection?.standardTemplateBinding;
	const connectionFor = (agentId: string) =>
		runtimeConnectionConsumerProjectionV1(
			dependencies.connectionConsumerControl
				? undefined
				: runtimeConnectionConsumerSnapshotForAgentV1(
						policy.connectionConsumerSnapshot,
						policy.connectionConsumerSnapshotsByAgent,
						agentId,
					),
			dependencies.connectionConsumerControl
				? undefined
				: runtimeConnectionInstallationRevisionForAgentV1(
						policy.connectionInstallationRevision,
						policy.connectionInstallationRevisionsByAgent,
						agentId,
					),
			templateBinding,
			dependencies.connectionConsumerControl
				? undefined
				: runtimeConnectionInstallationOAuthPublicationForAgentV1(
						policy.connectionInstallationOAuthPublication,
						policy.connectionInstallationOAuthPublicationsByAgent,
						agentId,
					),
		);
	function modelBindings(value: AgentWorkloadDesiredV1) {
		if (!modelProjection || !modelInjection) return undefined;
		if (
			value.agentId !== modelProjection.agentId ||
			value.configRevision !== modelProjection.configurationRevision ||
			Object.keys(value.env).some((name) => name.startsWith("AGENT_INFRA_")) ||
			(modelProjection.schemaVersion === 1 &&
				modelProjection.options.some(
					(option) =>
						!value.secretRefs.some(
							(ref) =>
								ref.name === option.secretRef.name &&
								ref.secretId === option.secretRef.secretId &&
								ref.secretVersion === option.secretRef.secretVersion &&
								ref.configRevision === option.secretRef.configRevision,
						),
				))
		)
			throw new WorkloadKubernetesError("policy");
		return modelInjection;
	}
	function workloadEnvironment(value: AgentWorkloadDesiredV1) {
		const connection = connectionFor(value.agentId);
		if (
			!dependencies.connectionConsumerControl &&
			value.replicas !== 0 &&
			Object.keys(value.env).some(isRuntimeConnectionEnvironmentV1)
		)
			throw new WorkloadKubernetesError("policy");
		if (
			Object.hasOwn(value.env, runtimeTextOnlyEnv) ||
			Object.hasOwn(value.env, "AGENT_INFRA_RUNTIME_TRANSPORT") ||
			Object.hasOwn(value.env, providerEvidenceEnv) ||
			Object.hasOwn(value.env, providerImageEnv)
		)
			throw new WorkloadKubernetesError("policy");
		const providerBinding =
			templateBinding &&
			(!templateBinding.transport ||
				supportsPaseoSessionBrowser(templateBinding.driver)) &&
			modelProjection &&
			selectProviderDeploymentBinding(
				policy.providerCapabilityEvidence,
				templateBinding.driver,
				value.imageDigest,
				`configuration-${modelProjection.configurationRevision}-${modelProjection.fingerprint}`,
				templateBinding.transport,
			);
		const injection = modelBindings(value);
		const skillHubRuntime = skillHubRuntimeEnvironmentV1(value);
		if (Object.hasOwn(value.env, runtimeSkillHubBindingEnvironmentNameV1))
			throw new WorkloadKubernetesError("policy");
		const binding = templateBinding;
		const runtimeDriver =
			binding?.driver ??
			(policy.runtimeAuth !== undefined &&
			value.runtimeManifest.interactionMode === "platform-adapter" &&
			value.runtimeManifest.protocol === "acp"
				? "acp"
				: undefined);
		if (
			injection &&
			(!binding ||
				binding.imageDigest !== value.imageDigest ||
				value.runtimeManifest.interactionMode !== "platform-adapter" ||
				modelProjection?.options.some(
					(option) => option.endpoint.protocol !== binding.protocol,
				))
		)
			throw new WorkloadKubernetesError("policy");
		const nativeCodex =
			standardTemplateBinding !== undefined &&
			injection !== undefined &&
			!policy.sigCoreSdkTrialImage &&
			runtimeDriver === "codex" &&
			templateBinding?.transport === undefined;
		if (
			(nativeCodex && policy.codexContainerBoundaryEnabled !== true) ||
			templateBinding?.transport === "paseo-sdk"
		)
			throw new WorkloadKubernetesError("policy");
		const runtimeAuth =
			value.runtimeManifest.interactionMode === "platform-adapter" &&
			policy.runtimeAuth
				? workloadRuntimeAuthEnvironmentV1(policy.runtimeAuth, value).filter(
						// Only standard templates use the platform's PORT convention.
						(entry) => entry.name !== "PORT" || injection !== undefined,
					)
				: [];
		if (runtimeAuth.some((entry) => Object.hasOwn(value.env, entry.name)))
			throw new WorkloadKubernetesError("policy");
		// File exchange is a platform input: a Workload env cannot add a
		// half-configured origin/token pair on its own.
		if (
			Object.keys(value.env).some((name) =>
				name.startsWith("AGENT_INFRA_RUNTIME_FILE_EXCHANGE_"),
			)
		)
			throw new WorkloadKubernetesError("policy");
		return [
			...Object.entries(value.env)
				.filter(
					([name]) =>
						!(
							dependencies.connectionConsumerControl &&
							isRuntimeConnectionEnvironmentV1(name)
						),
				)
				.map(([name, value]) => ({ name, value })),
			...(injection?.env ?? []),
			...(policy.sigCoreSdkTrialImage ||
			(runtimeDriver === "codex" && binding?.transport === "paseo-sdk-pod")
				? [{ name: runtimeTextOnlyEnv, value: "true" }]
				: []),
			...(runtimeDriver
				? [
						{
							name: providerEvidenceEnv,
							value: providerBinding
								? JSON.stringify(providerBinding.evidence)
								: "",
						},
						{ name: providerImageEnv, value: value.imageDigest },
					]
				: []),
			...(runtimeDriver
				? [{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: runtimeDriver }]
				: []),
			...codexContainerBoundaryEnvironmentV1({
				enabled: nativeCodex,
				serviceToken: dependencies.containerBoundaryServiceToken,
				scope: value.agentId,
			}),
			...(skillHubRuntime ? [skillHubRuntime] : []),
			...runtimeAuth,
			...workloadPublicRouteEnvironmentV1(value),
			...connection.env,
		];
	}
	function environmentSecrets(value: AgentWorkloadDesiredV1) {
		modelBindings(value);
		return value.secretRefs.filter(
			(ref) =>
				!(
					modelProjection?.schemaVersion === 1 &&
					modelProjection.options.some(
						(option) => option.secretRef.name === ref.name,
					)
				),
		);
	}
	function podReferencesSecret(
		pod: V1PodSpec | undefined,
		name: string,
	): boolean {
		return (
			!!pod &&
			([
				...pod.containers,
				...(pod.initContainers ?? []),
				...(pod.ephemeralContainers ?? []),
			].some(
				(container) =>
					container.env?.some(
						(entry) => entry.valueFrom?.secretKeyRef?.name === name,
					) ||
					container.envFrom?.some((entry) => entry.secretRef?.name === name),
			) ||
				(pod.volumes ?? []).some(
					(volume) =>
						volume.secret?.secretName === name ||
						volume.projected?.sources?.some(
							(source) => source.secret?.name === name,
						),
				) ||
				(pod.imagePullSecrets ?? []).some((secret) => secret.name === name))
		);
	}
	function matchesModelSecret(
		value: AgentWorkloadDesiredV1,
		secret: V1Secret | null,
	) {
		const injection = modelBindings(value);
		if (!injection) return true;
		if (!secret) return false;
		own(secret, value.agentId, value.workloadRevision, value.fence);
		return (
			!secret.metadata?.deletionTimestamp &&
			secret.immutable === true &&
			secret.type === "Opaque" &&
			secret.stringData === undefined &&
			hasSameStructure(secret.data, {
				configuration: Buffer.from(injection.configuration).toString("base64"),
			})
		);
	}
	const selector = (agentId: string) =>
		`${ownerLabel}=${workloadResourceNameV1(agentId)}`;
	const isOwnedSecret = (
		secret: V1Secret,
		value: AgentWorkloadDesiredV1,
		ref: AgentWorkloadDesiredV1["secretRefs"][number],
	) =>
		secret.metadata?.name === ref.name &&
		secret.metadata?.annotations?.[agentAnnotation] === value.agentId &&
		secret.metadata?.labels?.[ownerLabel] ===
			workloadResourceNameV1(value.agentId) &&
		secret.metadata?.annotations?.[secretIdAnnotation] === ref.secretId &&
		secret.metadata?.annotations?.[secretVersionAnnotation] ===
			String(ref.secretVersion) &&
		secret.metadata?.annotations?.[secretConfigRevisionAnnotation] ===
			String(ref.configRevision);
	const isLiveOwnedImmutableSecret = (
		secret: V1Secret,
		value: AgentWorkloadDesiredV1,
		ref: AgentWorkloadDesiredV1["secretRefs"][number],
	) =>
		!secret.metadata?.deletionTimestamp &&
		isOwnedSecret(secret, value, ref) &&
		secret.immutable === true &&
		secret.type === "Opaque";
	function desired(input: unknown) {
		const value = validateAgentWorkloadDesiredV1(input);
		assertWorkloadPublicRouteV1(policy, value);
		if (
			!dependencies.connectionConsumerControl &&
			value.replicas !== 0 &&
			Object.keys(value.env).some(isRuntimeConnectionEnvironmentV1)
		)
			throw new WorkloadKubernetesError("policy");
		const name = workloadResourceNameV1(value.agentId);
		const interactionOrigin =
			value.route.exposure === "self-managed"
				? value.route.interactionOrigin
				: undefined;
		if (
			value.namespaceRef !== policy.namespaceRef ||
			value.resourceProfileRef !== policy.resourceProfileRef ||
			(value.persistentVolume &&
				(value.persistentVolume.storageProfileRef !==
					policy.storageProfileRef ||
					value.persistentVolume.name !== `${name}-data`)) ||
			value.networkPolicy.deploymentPolicyRef !== policy.networkPolicyRef ||
			value.service.name !== name ||
			value.serviceAccount.name !== name ||
			value.route.name !== name ||
			(value.route.exposure === "platform-auth" &&
				!Object.keys(policy.platformAuthAnnotations).length) ||
			(value.route.exposure === "self-managed" &&
				interactionOrigin?.origin !==
					workloadPublicRouteV1(policy, value.agentId).interactionOrigin.origin)
		)
			throw new WorkloadKubernetesError("policy");
		return value;
	}
	function metadata(
		value: AgentWorkloadDesiredV1,
		name = workloadResourceNameV1(value.agentId),
	) {
		return {
			name,
			namespace: policy.namespace,
			labels: {
				[ownerLabel]: workloadResourceNameV1(value.agentId),
				[revisionLabel]: String(value.workloadRevision),
			},
			annotations: {
				[agentAnnotation]: value.agentId,
				"agent-infra.agora.io/config-revision": String(value.configRevision),
				"agent-infra.agora.io/fence": String(value.fence),
			},
		};
	}
	function own(
		object: KubernetesObject,
		agentId: string,
		revision: number,
		fence: number,
	) {
		if (
			object.metadata?.annotations?.[agentAnnotation] !== agentId ||
			object.metadata.labels?.[ownerLabel] !== workloadResourceNameV1(agentId)
		)
			throw new WorkloadKubernetesError("policy");
		const revisionValue = object.metadata.labels[revisionLabel];
		const fenceValue =
			object.metadata.annotations["agent-infra.agora.io/fence"];
		if (
			!/^[1-9][0-9]*$/.test(revisionValue ?? "") ||
			!/^[1-9][0-9]*$/.test(fenceValue ?? "")
		)
			throw new WorkloadKubernetesError("conflict");
		const currentRevision = Number(object.metadata.labels[revisionLabel]);
		const currentFence = Number(
			object.metadata.annotations["agent-infra.agora.io/fence"],
		);
		if (
			!Number.isSafeInteger(currentRevision) ||
			currentRevision < 1 ||
			currentRevision > revision ||
			!Number.isSafeInteger(currentFence) ||
			currentFence < 1 ||
			currentFence > fence
		)
			throw new WorkloadKubernetesError("conflict");
	}
	function hasCurrentMetadata(
		object: KubernetesObject,
		value: AgentWorkloadDesiredV1,
	) {
		return (
			object.metadata?.labels?.[revisionLabel] ===
				String(value.workloadRevision) &&
			object.metadata?.annotations?.[secretConfigRevisionAnnotation] ===
				String(value.configRevision) &&
			object.metadata?.annotations?.["agent-infra.agora.io/fence"] ===
				String(value.fence)
		);
	}
	function hasRecoveryMetadata(
		object: KubernetesObject,
		value: AgentWorkloadDesiredV1,
	) {
		const revision = Number(object.metadata?.labels?.[revisionLabel]);
		return (
			Number.isSafeInteger(revision) &&
			revision >= 1 &&
			revision <= value.workloadRevision &&
			object.metadata?.labels?.[ownerLabel] ===
				workloadResourceNameV1(value.agentId) &&
			object.metadata?.annotations?.[agentAnnotation] === value.agentId &&
			object.metadata?.annotations?.[secretConfigRevisionAnnotation] ===
				String(value.configRevision) &&
			object.metadata?.annotations?.["agent-infra.agora.io/fence"] ===
				String(value.fence)
		);
	}
	function hasSafeRoutingMetadata(
		value: AgentWorkloadDesiredV1,
		object: KubernetesObject,
	) {
		const expected = metadata(value);
		return (
			hasSameStructure(object.metadata?.labels, expected.labels) &&
			containsDesired(object.metadata?.annotations, expected.annotations) &&
			Object.keys(object.metadata?.annotations ?? {}).every(
				(key) =>
					key === fingerprintAnnotation ||
					Object.hasOwn(expected.annotations, key),
			)
		);
	}
	function hasSafeServiceAccount(
		value: AgentWorkloadDesiredV1,
		account: V1ServiceAccount,
	) {
		const expected = metadata(value);
		return (
			Object.keys(account).every((key) =>
				[
					"apiVersion",
					"kind",
					"metadata",
					"automountServiceAccountToken",
					"secrets",
					"imagePullSecrets",
				].includes(key),
			) &&
			account.apiVersion === "v1" &&
			account.kind === "ServiceAccount" &&
			account.automountServiceAccountToken === false &&
			(account.secrets?.length ?? 0) === 0 &&
			hasSameStructure(account.imagePullSecrets ?? [], []) &&
			hasSameStructure(account.metadata?.labels, expected.labels) &&
			containsDesired(account.metadata?.annotations, expected.annotations) &&
			Object.keys(account.metadata?.annotations ?? {}).every(
				(key) =>
					key === fingerprintAnnotation ||
					Object.hasOwn(expected.annotations, key),
			)
		);
	}

	function hasControllingWorkloadOwner(
		pod: V1Pod,
		workload: V1StatefulSet,
	): boolean {
		return Boolean(
			workload.metadata?.uid &&
				workload.metadata.name &&
				pod.metadata?.ownerReferences?.some(
					(owner) =>
						owner.apiVersion === "apps/v1" &&
						owner.kind === "StatefulSet" &&
						owner.name === workload.metadata?.name &&
						owner.uid === workload.metadata?.uid &&
						owner.controller === true,
				),
		);
	}
	function workloadPodSpec(
		value: AgentWorkloadDesiredV1,
		placement?: AgentWorkloadPlacementV1,
	): V1PodSpec {
		const skillHubMount = value.skillDeliveryImage
			? null
			: skillHubVolumeMountV1(value);
		const connection = connectionFor(value.agentId);
		const spec: V1PodSpec = {
			serviceAccountName: workloadResourceNameV1(value.agentId),
			...(policy.sigCoreSdkTrialImage ? { restartPolicy: "Always" } : {}),
			automountServiceAccountToken: false,
			...workloadImagePullSpecV1(
				policy.sigCoreSdkTrialImage ? undefined : policy.imagePullSecretName,
			),
			...agentWorkloadPodPlacementV1(placement),
			securityContext: agentPodSecurityContext(),
			containers: [
				{
					name: "agent",
					image: `${imageRepository}@${value.imageDigest}`,
					...(policy.sigCoreSdkTrialImage
						? { imagePullPolicy: "IfNotPresent" }
						: {}),
					resources: structuredClone(policy.resources),
					ports: [{ name: "runtime", containerPort: value.service.port }],
					env: workloadEnvironment(value),
					envFrom: environmentSecrets(value).map((ref) => ({
						secretRef: { name: ref.name },
					})),
					readinessProbe: {
						httpGet: {
							path: value.health.path,
							port: value.service.port,
						},
						timeoutSeconds: value.health.timeoutSeconds,
						failureThreshold: value.health.failureThreshold,
						periodSeconds: 1,
					},
					securityContext: agentContainerSecurityContext(),
					volumeMounts: [
						...connection.volumeMounts,
						{
							name: "data",
							mountPath: value.persistentVolume?.mountPath ?? "/workspace",
							...(skillHubMount
								? { subPath: skillHubRuntimeDataSubPathV1 }
								: {}),
						},
						{ name: "runtime-tmp", mountPath: "/tmp" },
						...(skillHubMount ? [skillHubMount] : []),
					],
				},
			],
			volumes: [
				...connection.volumes,
				{
					name: "data",
					...(policy.sigCoreSdkTrialImage || !value.persistentVolume
						? { emptyDir: {} }
						: {
								persistentVolumeClaim: {
									claimName: value.persistentVolume.name,
								},
							}),
				},
				{
					name: "runtime-tmp",
					emptyDir: { medium: "Memory", sizeLimit: "128Mi" },
				},
			],
		};
		if (policy.sigCoreSdkTrialImage)
			addPiCompanion(spec, "data", policy.resources, "codex");
		return spec;
	}
	const {
		placementRecord,
		hasSafePodMetadata,
		hasUnsafePodSpec,
		hasDriftedImmutableStatefulSetSpec,
		hasDriftedStatefulSetSpec,
		normalizeStatefulSetSpecRevision,
		canResumeScaledDownStatefulSet,
		hasDriftedPodSpec,
	} = createKubernetesPodValidationV1({
		workspaceSnapshotProjection: dependencies.workspaceSnapshotProjection,
		connectionConsumerControl: dependencies.connectionConsumerControl,
		policy,
		imageRepository,
		standardTemplateBinding: templateBinding,
		workloadPodSpec,
		workloadEnvironment,
		environmentSecrets,
	});

	function serviceSpec(
		value: AgentWorkloadDesiredV1,
		selector: Readonly<Record<string, string>>,
	): NonNullable<V1Service["spec"]> {
		return {
			type: "ClusterIP",
			selector,
			ports: [
				{
					name: "runtime",
					port: value.service.port,
					targetPort: value.service.port,
				},
			],
		};
	}
	function persistentVolumeClaimSpec(): NonNullable<
		V1PersistentVolumeClaim["spec"]
	> {
		return {
			accessModes: ["ReadWriteOnce"],
			...(policy.storageClassName
				? { storageClassName: policy.storageClassName }
				: {}),
			resources: { requests: { storage: policy.storageSize } },
		};
	}
	function matchesPersistentVolumeClaimSpec(
		actual: V1PersistentVolumeClaim["spec"] | undefined,
	): boolean {
		const allowedFields = [
			"accessModes",
			"resources",
			"storageClassName",
			"volumeMode",
			"volumeName",
		];
		if (
			!actual ||
			Object.entries(actual).some(
				([key, value]) => value !== undefined && !allowedFields.includes(key),
			)
		)
			return false;
		const storage = actual?.resources?.requests?.storage;
		const observed =
			typeof storage === "string" ? quantityRatio(storage) : undefined;
		const expected = quantityRatio(policy.storageSize);
		return (
			observed !== undefined &&
			expected !== undefined &&
			observed[0] * expected[1] === expected[0] * observed[1] &&
			containsDesired(
				{
					...actual,
					resources: {
						...actual?.resources,
						requests: {
							...actual?.resources?.requests,
							storage: policy.storageSize,
						},
					},
				},
				persistentVolumeClaimSpec(),
			) &&
			(actual?.volumeMode === undefined ||
				actual.volumeMode === "Filesystem") &&
			actual?.selector === undefined &&
			actual?.dataSource === undefined &&
			actual?.dataSourceRef === undefined
		);
	}
	function ingress(value: AgentWorkloadDesiredV1): V1Ingress {
		const name = workloadResourceNameV1(value.agentId);
		const location = workloadPublicRouteV1(policy, value.agentId);
		const host = location.host;
		return {
			apiVersion: "networking.k8s.io/v1",
			kind: "Ingress",
			metadata: {
				...metadata(value),
				annotations: {
					...metadata(value).annotations,
					...(value.route.exposure === "platform-auth"
						? policy.platformAuthAnnotations
						: {}),
				},
			},
			spec: {
				ingressClassName: policy.ingressClassName,
				tls: [{ hosts: [host], secretName: location.tlsSecretName }],
				rules: [
					{
						host,
						http: {
							paths: [
								{
									path: location.path,
									pathType: "Prefix",
									backend: {
										service: {
											name,
											port: { number: value.service.port },
										},
									},
								},
							],
						},
					},
				],
			},
		};
	}
	function networkPolicy(value: AgentWorkloadDesiredV1): V1NetworkPolicy {
		// Spec §10.1: the same pure function the deployment preflight digests.
		const spec = networkPolicySpecV1({
			variant: (dependencies.workspaceSnapshotProjection
				? `${value.route.exposure}+snapshot`
				: value.route.exposure) as NetworkPolicyVariantV1,
			config: {
				workerSelector: policy.workerSelector,
				routeNamespace: policy.routeNamespace,
				routeSelector: policy.routeSelector,
				platformApiSelector: policy.platformApiSelector,
				workspaceSnapshotProjection: Boolean(
					dependencies.workspaceSnapshotProjection,
				),
				egress: policy,
			},
			substitutions: {
				agentSelector: {
					key: ownerLabel,
					value: workloadResourceNameV1(value.agentId),
				},
				port: value.service.port,
			},
			egress: egress as unknown as NetworkPolicyEgressRuleV1[],
		});
		return {
			apiVersion: "networking.k8s.io/v1",
			kind: "NetworkPolicy",
			metadata: {
				...metadata(value),
				annotations: {
					...metadata(value).annotations,
					...nativeEgressPolicyAnnotationsV1(policy.nativeEgress),
				},
			},
			spec: toClientNetworkPolicySpecV1(spec),
		};
	}
	return {
		workloadPodSpec,
		modelBindings,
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
	};
}
