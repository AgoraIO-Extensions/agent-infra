import { createHash, type KeyObject, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	CODEX_SESSION_EXECUTOR_ATTESTATION_ENV,
	CODEX_SESSION_EXECUTOR_BINDING_ENV,
	type CodexSessionExecutorBindingV1,
	codexConversationKey,
	codexDeploymentProjectDirectory,
	codexSessionExecutorBindingDigestV1,
	createCodexSessionExecutorBindingV1,
	issueExecutorStartIdentityV1,
	piPodPaths,
	providerEvidenceEnv,
	providerImageEnv,
	resolveProviderRegistration,
	supportsPaseoSessionBrowser,
	verifyCodexSessionExecutorBindingV1,
} from "@agent-infra/agent-runtime";
import type { ExecutorInstanceStateV2 } from "@agent-infra/contracts/runtime";
import {
	type PaseoReadOnlyConnectionActionV1,
	PaseoReadOnlyConnectionActionV1Schema,
	paseoReadOnlyConnectionActionEnv,
	RuntimeModelConfigurationV4Schema,
	type RuntimeOAuthBindingReadDescriptorV1,
	RuntimeOAuthBindingReadDescriptorV1Schema,
	type RuntimeOAuthConfigurationV1,
	RuntimeOAuthConfigurationV1Schema,
	type RuntimeSkillHubBindingV1,
	RuntimeSkillHubBindingV1Schema,
	runtimeSkillHubBindingEnvironmentNameV1,
} from "@agent-infra/contracts/runtime";
import { runtimeOAuthConfigurationFingerprintV1 } from "@agent-infra/contracts/runtime/oauth-installation-node";
import type { AgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	decideSessionSandboxDrainObservationV1,
	observedComputeInstanceIdV1,
	type SessionSandboxDeletionProgressV1,
	type SessionSandboxLifecycleV1,
	type SessionSandboxObservationV1,
	type SessionSandboxReserveExecutorStartupV1,
	type SessionSandboxResourceIdentityV1,
	type SessionSandboxStopReceiptV1,
	sessionSandboxTransportTokenV1,
	type TaskPrincipalV1,
	validateSessionRuntimePlacementV1,
} from "@agent-infra/platform-core";
import type {
	KubernetesObject,
	V1Container,
	V1EnvVar,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Pod,
	V1PodSecurityContext,
	V1PodSpec,
	V1Secret,
	V1Service,
	V1ServiceAccount,
	V1VolumeMount,
} from "@kubernetes/client-node";
import {
	type AgentWorkloadPlacementV1,
	acsPodMetadataV1,
	agentWorkloadPlacementShapeV1,
	agentWorkloadPodPlacementV1,
	isProviderPodAnnotationV1,
	type SessionRuntimePlacementV1,
	withoutAcsStorageDefaultV1,
} from "./agent-workload-placement.js";
import {
	type CodexSessionExecutorPolicyV1,
	executorStartupDeadlineAnnotationV1,
	executorStartupPodProjectionV1,
	executorStartupRefV1,
	sessionExecutorAttestationSecretKeyV1,
	sessionExecutorBindingSecretKeyV1,
	sessionExecutorContainerNameV1,
	sessionExecutorPodEnvironmentV1,
	sessionExecutorPodProjectionV1,
	validateCodexSessionExecutorPolicyV1,
} from "./codex-session-executor.js";
import {
	isRuntimeConnectionEnvironmentV1,
	runtimeConnectionConsumerAnnotation,
	runtimeConnectionConsumerControlPodV1,
	runtimeConnectionConsumerProjectionV1,
} from "./connection-consumer-projection.js";
import {
	connectionInstallInitializerV1,
	connectionInstallPublicationContractEnvironmentV1,
	connectionInstallReadbackSecretKeyV1,
	projectSessionSandboxConnectionInstallV1,
	type SessionSandboxConnectionInstallBootstrapV1,
} from "./connection-install-bootstrap.js";
import {
	connectionManualPublicationDescriptorV1,
	connectionManualPublicationProofAnnotationV1,
	connectionManualPublicationProofMatchesV1,
	parseConnectionManualPublicationContractV1,
} from "./connection-manual-publication.js";
import type { ExecutorInstanceControlV2 } from "./executor-instance-startup.js";
import { immutableImagePullPolicyMatches } from "./immutable-image-pull-policy.js";
import type { WorkerKubernetesClientV1 } from "./kubernetes-client.js";
import { WorkloadKubernetesError } from "./kubernetes-client.js";
import {
	agentAnnotation,
	agentContainerSecurityContext,
	agentPodSecurityContext,
	matchesResources,
	ownerLabel,
	quantityRatio,
	workloadImagePullSpecV1,
	workloadResourceNameV1,
} from "./kubernetes-runtime-comparison.js";
import { skillHubVolumeMountV1 } from "./kubernetes-runtime-skill-mount.js";
import { maintenanceViewClaim } from "./maintenance-session-view.js";
import { addPiCompanion, piCompanionImage, piCompanionName } from "./pi-pod.js";
import { runtimeTextOnlyEnv } from "./sig-core-sdk-trial.js";
import {
	readSkillHubDeliveryV1,
	skillHubDeliveryProjectionV1,
} from "./skill-hub-delivery.js";
import {
	hasAdditionalEgressPolicyV1,
	nativeEgressPolicyAnnotationsV1,
	nativeEgressPolicyAnnotationV1,
	requireWorkspaceSnapshotEgressV1,
	type WorkloadEgressPolicyV1,
	workloadEgressRulesV1,
} from "./workload-network.js";
import {
	isFileExchangeOriginV1,
	isWorkloadFileExchangeEgressCurrentV1,
} from "./workload-runtime-auth.js";
import {
	addWorkspaceCheckpointRestoreV1,
	type CheckpointPodSettingsV1,
	checkpointAcceptanceNamespaceEnvV1,
	checkpointRestoreCommandV1,
	checkpointRestoreContainerV1,
	observeWorkspaceCheckpointRestoreV1,
} from "./workspace-checkpoint-pod.js";
import {
	applyWorkspaceSnapshotProjectionV1,
	type WorkspaceSnapshotPodProjectionV1,
	workspaceSnapshotPodSpecMatchesV1,
} from "./workspace-snapshot-materializer.js";
import { workspaceSnapshotPodObservationV1 } from "./workspace-snapshot-observation.js";
import { writeWorkspaceSnapshotSecretV1 } from "./workspace-snapshot-secret.js";

/**
 * Runtime inputs for one Session Sandbox (#1466). `modelConfiguration` and
 * `serviceToken` are written only to that Sandbox's own Secret; the Pod refers
 * to them by key and never receives a deployment-level credential.
 */
export interface SessionSandboxRuntimeInputV1 {
	readonly browserWorkloadRevision?: number;
	readonly archiveReadinessWorkloadRevision?: number;
	readonly textOnly?: true;
	readonly transport?: "paseo-sdk" | "paseo-sdk-pod";
	readonly companionCpuLimitPercent?: 80;
	readonly providerBinding?: import("@agent-infra/agent-runtime").ProviderDeploymentBinding;
	readonly driver: "codex" | "claude" | "acp" | "pi";
	/** Non-sensitive keyless V4 configuration from the verified projection. */
	readonly modelConfiguration: string;
	readonly workerId: string;
	readonly grantKeyId: string;
	readonly grantPublicKey: string;
	readonly grantIssuer: string;
	/** Per-Sandbox transport token from {@link sessionSandboxServiceTokenV1}. */
	readonly serviceToken: string;
	/** Explicit deployment approval for the Codex container-boundary mode. */
	readonly codexContainerBoundaryEnabled?: boolean;
	readonly codexContainerBoundaryAttestation?: string;
	/** Session scope for non-Codex or SDK-managed templates. */
	readonly sessionScopeAttestation?: string;
	readonly sessionExecutor?: {
		readonly binding: CodexSessionExecutorBindingV1;
		readonly attestation: string;
	};
	/** Deployment-approved in-cluster Worker origin for native metadata callbacks. */
	readonly nativeMetadataWorkerOrigin?: string;
	/**
	 * Runtime 文件交换（#3276）：origin 与 Agent Workload 取同一部署配置；token 是
	 * `sessionSandboxFileExchangeTokenV1` 按本分配派生的值，只写进本 Sandbox 的 Secret，
	 * Pod 以 secretKeyRef 引用。缺失时两个变量都不注入，Runtime FileBridge 保持关闭。
	 */
	readonly fileExchange?: {
		readonly origin: string;
		readonly serviceToken: string;
	};
	/** Custom platform-adapter Secret references copied into this Session only. */
	readonly custom?: {
		readonly secretRefs: readonly AgentWorkloadDesiredV1["secretRefs"][number][];
	};
}

/** Apply only to new/running resources. Historical render and cleanup still use the original inputs. */
export function assertSessionSandboxRuntimeForCreateV1(
	allocation: SessionSandboxResourceInputV1,
) {
	if (allocation.desiredState !== "running") return;
	const runtime = allocation.runtime;
	if (!runtime || runtime.transport === "paseo-sdk")
		throw new WorkloadKubernetesError("policy");
	if (
		runtime.driver === "codex" &&
		!runtime.transport &&
		!runtime.sessionExecutor &&
		(runtime.codexContainerBoundaryEnabled !== true ||
			allocation.oauthProvisioning ||
			allocation.connectionInstallBootstrap)
	)
		throw new WorkloadKubernetesError("policy");
}

export interface SessionSandboxCustomSecretMaterializationV1 {
	/** Plaintext exists only during the Worker -> Session Secret write. */
	readonly data: Readonly<Record<string, string>>;
	readonly environmentNames: readonly string[];
}

const customSecretMaterializations = new WeakMap<
	SessionSandboxResourceInputV1,
	SessionSandboxCustomSecretMaterializationV1
>();

/** Bind ephemeral custom Secret material to one in-memory allocation object. */
export function bindSessionSandboxCustomSecretMaterializationV1(
	allocation: SessionSandboxAllocationV1,
	materialization: SessionSandboxCustomSecretMaterializationV1,
): void {
	customSecretMaterializations.set(allocation, materialization);
}

/**
 * Transport token bound to one Sandbox. The Worker recomputes it for each
 * route, so nothing extra is stored and rotating the deployment token rotates
 * every Sandbox token. It is not valid for another Sandbox or an Agent Workload.
 */
export function sessionSandboxServiceTokenV1(
	deploymentServiceToken: string,
	namespace: string,
	sandboxId: string,
): string {
	if (!deploymentServiceToken || !namespace || !sandboxId)
		throw new WorkloadKubernetesError("policy");
	return sessionSandboxTransportTokenV1(
		deploymentServiceToken,
		namespace,
		sandboxId,
	);
}

/** Unique to the Sandbox generation/fence, never shared across Session attempts. */
export function sessionSnapshotSecretNameV1(
	allocation: Pick<
		SessionSandboxResourceInputV1,
		"sandboxId" | "generation" | "resourceFence"
	>,
) {
	return `sandbox-ws-${createHash("sha256")
		.update(
			JSON.stringify([
				allocation.sandboxId,
				allocation.generation,
				allocation.resourceFence,
			]),
		)
		.digest("hex")
		.slice(0, 32)}`;
}
const sessionSandboxTokenPattern = /^[A-Za-z0-9_-]{43}$/;
/** Session Pod 唯一 Runtime 容器名；渲染、启动观测与预留 bootstrap 共用（#3922）。 */
export const sessionSandboxRuntimeContainerName = "runtime";
/** 本 Sandbox Secret 中文件交换派生 token 的键（#3276）。 */
export const sessionSandboxFileExchangeSecretKey = "file-exchange-token";
export const sessionSandboxContainerBoundaryAttestationSecretKey =
	"container-boundary-attestation";
export const sessionSandboxSessionScopeAttestationSecretKey =
	"session-scope-attestation";
const runtimeTextPattern = /^[\x21-\x7e]{1,256}$/;
export function isNativeMetadataWorkerOriginV1(
	value: unknown,
): value is string {
	if (typeof value !== "string") return false;
	try {
		const origin = new URL(value);
		const releaseScopedService =
			/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?-platform-worker-native-metadata$/.test(
				origin.hostname,
			);
		return (
			origin.protocol === "http:" &&
			origin.username === "" &&
			origin.password === "" &&
			(origin.hostname === "platform-worker-native-metadata" ||
				releaseScopedService) &&
			(origin.port === "" || origin.port === "80") &&
			(origin.pathname === "/" || origin.pathname === "") &&
			origin.search === "" &&
			origin.hash === ""
		);
	} catch {
		return false;
	}
}
const runtimeTmpVolume = {
	name: "runtime-tmp",
	emptyDir: { medium: "Memory", sizeLimit: "128Mi" },
} as const;

/** Typed handoff for the #1250 Store allocation authority. */
export interface SessionSandboxOAuthProvisioningV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly sessionId: string;
	readonly sandboxId: string;
	readonly sessionGeneration: number;
	readonly principal: { readonly kind: "user"; readonly id: string };
	readonly configuration: RuntimeOAuthConfigurationV1;
	readonly tlsSecretRef: {
		readonly name: string;
		readonly certKey: string;
		readonly keyKey: string;
	};
	readonly callbackAuthSecretRef: {
		readonly name: string;
		readonly key: string;
	};
	readonly bindingRead?: {
		readonly descriptor: RuntimeOAuthBindingReadDescriptorV1;
		readonly serviceAuthSecretRef: {
			readonly name: string;
			readonly key: string;
		};
	};
	readonly apiSelector: Readonly<Record<string, string>>;
}

/** The authoritative template and image are checked before attaching a maintenance view. */
export function nativeProjectTemplate(
	runtime: SessionSandboxRuntimeInputV1 | null,
) {
	if (runtime?.driver === "acp" && runtime.transport !== "paseo-sdk")
		return "opencode";
	if (runtime?.driver === "claude" && runtime.transport === undefined)
		return "claude";
	if (runtime?.driver === "pi" && runtime.transport === undefined) return "pi";
	if (
		runtime?.driver === "codex" &&
		(runtime.transport === undefined || runtime.transport === "paseo-sdk-pod")
	)
		return "codex";
	return undefined;
}

export interface SessionSandboxAllocationV1 {
	readonly sessionRuntimePlacement?: SessionRuntimePlacementV1;
	readonly maintenanceView?: true;
	readonly podController?: "sig-core-v1.0.12";
	readonly corePlacement?: AgentWorkloadPlacementV1;
	readonly piSessionPlacement?: AgentWorkloadPlacementV1;
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly sessionId: string;
	readonly sandboxId: string;
	readonly principal: SessionSandboxPrincipalV1;
	readonly channelId: string;
	readonly resourceName: string;
	readonly workspaceScope: string;
	readonly generation: number;
	readonly resourceFence: number;
	readonly namespace: string;
	readonly podName: string;
	readonly serviceName: string;
	readonly serviceAccountName: string;
	readonly pvcName: string;
	readonly networkPolicyName: string;
	/** This Sandbox's own credential Secret; never shared with another Sandbox. */
	readonly secretName: string;
	/**
	 * Deployment-approved egress (Spec §10.1.1), assembled by the Worker from its
	 * reviewed policy; never from Store claims, requests or Runtime replies.
	 */
	readonly egress: WorkloadEgressPolicyV1;
	readonly imageDigest: string;
	/** Deployment-owned kubelet pull reference, never copied into Runtime inputs. */
	readonly imagePullSecretName?: string;
	readonly authorizedIngressSelector: Readonly<Record<string, string>>;
	readonly containerPort: number;
	readonly workspaceMountPath: string;
	readonly env?: Readonly<Record<string, string>>;
	/**
	 * Verified V4 projection and Worker runtime auth, assembled by the Worker.
	 * 排空（drain）路径若原 payload 未保存 modelProjection（旧 payload 形状），
	 * 此字段为 null；只有 desiredState === "running" 的准备操作才强制要求非 null。
	 */
	readonly runtime: SessionSandboxRuntimeInputV1 | null;
	/** Frozen Hub package input from the Store's verified deployment. */
	readonly skillHub?: RuntimeSkillHubBindingV1;
	readonly skillDeliveryImage?: string;
	readonly connectionConsumerSnapshot?: string | null;
	readonly connectionInstallationRevision?: string | null;
	readonly connectionInstallationOAuthPublication?: boolean;
	readonly paseoReadOnlyConnectionAction?: PaseoReadOnlyConnectionActionV1;
	readonly oauthProvisioning?: SessionSandboxOAuthProvisioningV1;
	readonly connectionInstallBootstrap?: SessionSandboxConnectionInstallBootstrapV1;
	readonly resources: {
		readonly requests: { readonly cpu: string; readonly memory: string };
		readonly limits: { readonly cpu: string; readonly memory: string };
	};
	/** Trusted deployment resource layout; absent preserves the existing single container. */
	readonly codexSessionExecutor?: CodexSessionExecutorPolicyV1;
	readonly executorDrainIdentity?: true;
	readonly executorStartupDeadline?: number;
	readonly executorInstance?: ExecutorInstanceStateV2;
	readonly storageSize: string;
	readonly storageClassName?: string;
	readonly desiredState: "running" | "stopped";
	/** Server-derived Session snapshot projection; never accepted from Runtime. */
	readonly workspaceSnapshotProjection?: WorkspaceSnapshotPodProjectionV1;
	readonly checkpoint?: CheckpointPodSettingsV1;
}

/**
 * Resource-only input for a pre-created reserve. It deliberately omits the
 * principal and channel: an unclaimed reserve is not a Platform Conversation
 * and must never be represented as one with a synthetic principal.
 */
export type SessionSandboxResourceInputV1 = Omit<
	SessionSandboxAllocationV1,
	"principal" | "channelId"
>;

type PvcSessionResources = readonly [
	V1ServiceAccount,
	V1PersistentVolumeClaim,
	V1NetworkPolicy,
	V1Service,
	V1Secret,
	V1Pod,
];
type CheckpointSessionResources = readonly [
	V1ServiceAccount,
	V1NetworkPolicy,
	V1Service,
	V1Secret,
	V1Pod,
];
export type SessionSandboxResourceSetV1 =
	| PvcSessionResources
	| CheckpointSessionResources;

function sandboxPod(resources: SessionSandboxResourceSetV1) {
	return resources.length === 6 ? resources[5] : resources[4];
}

function sandboxNetworkPolicy(resources: SessionSandboxResourceSetV1) {
	return resources.length === 6 ? resources[2] : resources[1];
}

/** Kinds that hold compute, routing or credentials; absent once stopped. */
const stoppedAbsentKinds = new Set(["Pod", "Service", "Secret"]);

export type SessionSandboxPrincipalV1 = TaskPrincipalV1;

interface SessionSandboxLabelIdentityV1 {
	readonly agentId: string;
	readonly sessionId: string;
	readonly sandboxId: string;
	readonly generation: number;
}

const labelValuePattern = /^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const boundedRef = (prefix: string, value: string) =>
	`${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;

/**
 * Selector labels for one Session Sandbox. Kubernetes label values are at most
 * 63 characters, so Agent and Session IDs are bounded hashes; the exact IDs live
 * in {@link sessionSandboxIdentityAnnotationsV1}. The key differs from the
 * Agent Workload's `agent-infra.agora.io/agent` so Agent selectors never match.
 */
export function sessionSandboxLabelsV1(
	identity: SessionSandboxLabelIdentityV1,
): Readonly<Record<string, string>> {
	const labels = {
		// This Worker-owned marker is also available to NetworkPolicy selectors;
		// the exact Sandbox identity remains bound by the four labels below.
		"agent-infra.agora.io/managed": "session-sandbox-v1",
		"agent-infra.agora.io/agent-ref": boundedRef("agent", identity.agentId),
		"agent-infra.agora.io/session-ref": boundedRef(
			"session",
			identity.sessionId,
		),
		"agent-infra.agora.io/sandbox-id": identity.sandboxId,
		"agent-infra.agora.io/generation": String(identity.generation),
	};
	if (Object.values(labels).some((value) => !labelValuePattern.test(value)))
		throw new WorkloadKubernetesError("policy");
	return labels;
}

/** Exact identity verified alongside the bounded selector labels. */
export function sessionSandboxIdentityAnnotationsV1(
	identity: Pick<SessionSandboxLabelIdentityV1, "agentId" | "sessionId">,
): Readonly<Record<string, string>> {
	return {
		"agent-infra.agora.io/agent-id": identity.agentId,
		"agent-infra.agora.io/session-id": identity.sessionId,
	};
}

/** True when an object carries this Sandbox's labels and exact identity. */
export function hasSessionSandboxIdentityV1(
	object: KubernetesObject | null | undefined,
	identity: SessionSandboxLabelIdentityV1,
): boolean {
	const labels = object?.metadata?.labels ?? {};
	const annotations = object?.metadata?.annotations ?? {};
	return (
		sessionSandboxLabelsMatchV1(labels, sessionSandboxLabelsV1(identity)) &&
		Object.entries(sessionSandboxIdentityAnnotationsV1(identity)).every(
			([key, value]) => annotations[key] === value,
		)
	);
}

const sessionSandboxManagedLabel = "agent-infra.agora.io/managed";

/**
 * 实际标签（或 selector）是否包含全部期望项。`managed` 标签只是给 NetworkPolicy 用的标记
 * （#2684），不是 Sandbox 身份：#2684 之前创建的资源没有它（只有同名注解），所以允许它缺失，
 * 但不允许取别的值；其余标签照旧严格匹配（#2691）。
 */
export function sessionSandboxLabelsMatchV1(
	actual: Readonly<Record<string, string>> | undefined,
	expected: Readonly<Record<string, string>>,
): boolean {
	return Object.entries(expected).every(
		([key, value]) =>
			actual?.[key] === value ||
			(key === sessionSandboxManagedLabel && actual?.[key] === undefined),
	);
}

/** selector 与期望完全相同；#2684 之前创建的对象可以少 managed 这一项（#2691）。 */
export function sessionSandboxSelectorMatchesV1(
	actual: Readonly<Record<string, string>> | undefined,
	expected: Readonly<Record<string, string>>,
): boolean {
	// 没有 selector 的 Service 不是任何 Sandbox 的路由，不论期望里还剩哪些键。
	if (!actual) return false;
	const comparable = legacyComparableLabels(actual, expected) ?? {};
	return (
		Object.keys(actual).length === Object.keys(comparable).length &&
		Object.entries(comparable).every(([key, value]) => actual[key] === value)
	);
}

/** 期望的 selector/matchLabels；实际对象是 #2684 之前创建的（没有 managed 项）时去掉这一项（#2691）。 */
function legacyComparableLabels(
	actual: Readonly<Record<string, string>> | undefined,
	expected: Readonly<Record<string, string>> | undefined,
) {
	if (
		!expected ||
		expected[sessionSandboxManagedLabel] === undefined ||
		actual?.[sessionSandboxManagedLabel] !== undefined
	)
		return expected;
	const { [sessionSandboxManagedLabel]: _marker, ...legacy } = expected;
	return legacy;
}

const labels = (
	allocation: Pick<
		SessionSandboxAllocationV1,
		"agentId" | "sessionId" | "sandboxId" | "generation"
	>,
) => sessionSandboxLabelsV1(allocation);

function metadata(
	allocation: Pick<
		SessionSandboxAllocationV1,
		| "namespace"
		| "agentId"
		| "sessionId"
		| "sandboxId"
		| "generation"
		| "resourceFence"
	>,
	name: string,
) {
	return {
		namespace: allocation.namespace,
		name,
		labels: { ...labels(allocation) },
		annotations: {
			...sessionSandboxIdentityAnnotationsV1(allocation),
			"agent-infra.agora.io/fence": String(allocation.resourceFence),
			"agent-infra.agora.io/managed": "session-sandbox-v1",
		},
	};
}

function oauthProvisioning(value: SessionSandboxResourceInputV1) {
	try {
		const input = value.oauthProvisioning;
		if (input === undefined || value.desiredState === "stopped")
			return undefined;
		const fail = () => {
			throw new WorkloadKubernetesError("policy");
		};
		if (
			!input ||
			typeof input !== "object" ||
			Object.keys(input).sort().join(",") !==
				[
					"agentId",
					"apiSelector",
					"callbackAuthSecretRef",
					"configuration",
					"principal",
					"sandboxId",
					"schemaVersion",
					"sessionGeneration",
					"sessionId",
					"tlsSecretRef",
					...(input.bindingRead === undefined ? [] : ["bindingRead"]),
				]
					.sort()
					.join(",")
		)
			fail();
		const configuration = RuntimeOAuthConfigurationV1Schema.safeParse(
			input.configuration,
		);
		if (!configuration.success) return fail();
		const config = configuration.data;
		if (Buffer.byteLength(JSON.stringify(config), "utf8") > 8192) return fail();
		if (input.bindingRead !== undefined) {
			if (
				!input.bindingRead ||
				Object.keys(input.bindingRead).sort().join(",") !==
					"descriptor,serviceAuthSecretRef"
			)
				fail();
			const descriptor = RuntimeOAuthBindingReadDescriptorV1Schema.parse(
				input.bindingRead.descriptor,
			);
			if (
				Buffer.byteLength(JSON.stringify(descriptor)) > 65_536 ||
				descriptor.clientId !== config.clientId ||
				descriptor.configurationFingerprint !==
					runtimeOAuthConfigurationFingerprintV1(config)
			)
				fail();
		}
		const actualPrincipal =
			(value as Partial<SessionSandboxAllocationV1>).principal ??
			input.principal;
		if (
			input.schemaVersion !== 1 ||
			input.agentId !== value.agentId ||
			input.sessionId !== value.sessionId ||
			input.sandboxId !== value.sandboxId ||
			input.sessionGeneration !== value.generation ||
			!actualPrincipal ||
			actualPrincipal.kind !== "user" ||
			stableJson(input.principal) !== stableJson(actualPrincipal) ||
			!value.runtime ||
			value.runtime.custom ||
			value.desiredState !== "running" ||
			config.patBinding !== undefined ||
			"clientRegistration" in config ||
			!value.connectionConsumerSnapshot ||
			!value.connectionInstallationRevision ||
			value.connectionInstallationOAuthPublication !== true
		)
			fail();
		const origin = new URL(config.runtimeOrigin);
		if (
			origin.hostname !== `${value.serviceName}.${value.namespace}.svc` ||
			origin.pathname !== "/" ||
			!origin.port ||
			Number(origin.port) < 1024 ||
			Number(origin.port) === value.containerPort
		)
			fail();
		const snapshot = JSON.parse(value.connectionConsumerSnapshot ?? "null");
		if (
			config.configFingerprint !== snapshot.approval?.configFingerprint ||
			stableJson(config.source) !== stableJson(snapshot.approval?.source) ||
			config.resource !==
				snapshot.profile?.publicOrigin + snapshot.profile?.mcpPath ||
			new URL(config.issuer).origin !== snapshot.profile?.publicOrigin
		)
			fail();
		for (const [ref, keys] of [
			[input.tlsSecretRef, ["certKey", "keyKey", "name"]],
			[input.callbackAuthSecretRef, ["key", "name"]],
			...(input.bindingRead
				? [[input.bindingRead.serviceAuthSecretRef, ["key", "name"]] as const]
				: []),
		] as const) {
			if (
				!ref ||
				Object.keys(ref).sort().join(",") !== keys.join(",") ||
				!/^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/.test(ref.name) ||
				Object.values(ref).some(
					(v) => typeof v !== "string" || !/^[A-Za-z0-9._-]{1,253}$/.test(v),
				)
			)
				fail();
		}
		if (
			!input.apiSelector ||
			Object.getPrototypeOf(input.apiSelector) !== Object.prototype ||
			Object.keys(input.apiSelector).length === 0 ||
			Object.entries(input.apiSelector).some(
				([k, v]) =>
					!/^[A-Za-z0-9./_-]{1,253}$/.test(k) ||
					!/^[A-Za-z0-9._-]{1,63}$/.test(v),
			)
		)
			fail();
		return { input, configuration: config, port: Number(origin.port) };
	} catch {
		// A malformed trusted installation disables OAuth, not ordinary Session work.
		return undefined;
	}
}

function validateResourceInput(value: SessionSandboxResourceInputV1) {
	oauthProvisioning(value);
	skillHubDeliveryProjectionV1(value.skillHub, value.skillDeliveryImage);
	workloadImagePullSpecV1(value.imagePullSecretName);
	if (
		value.checkpoint &&
		(value.podController ||
			value.sessionRuntimePlacement ||
			value.corePlacement ||
			(value.desiredState === "running" &&
				(value.runtime?.driver !== "pi" ||
					value.runtime.custom ||
					!value.runtime.fileExchange)) ||
			!Number.isSafeInteger(value.checkpoint.volumeBytes) ||
			value.checkpoint.volumeBytes <= 10 * 1024 ** 3 ||
			!Number.isSafeInteger(value.checkpoint.ephemeralStorageBytes) ||
			value.checkpoint.ephemeralStorageBytes <= value.checkpoint.volumeBytes ||
			!/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(value.checkpoint.initImage))
	)
		throw new WorkloadKubernetesError("policy");
	if (value.skillHub !== undefined) {
		const parsed = RuntimeSkillHubBindingV1Schema.safeParse(value.skillHub);
		if (
			!parsed.success ||
			parsed.data.agentId !== value.agentId ||
			parsed.data.projections.length === 0
		)
			throw new WorkloadKubernetesError("policy");
	}
	if (
		value.schemaVersion !== 1 ||
		!value.agentId ||
		!value.sessionId ||
		!value.sandboxId ||
		value.resourceName !== `sandbox-${value.sandboxId}` ||
		value.workspaceScope !== value.sandboxId ||
		!Number.isSafeInteger(value.generation) ||
		value.generation < 1 ||
		!Number.isSafeInteger(value.resourceFence) ||
		value.resourceFence < 1 ||
		!/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(value.namespace) ||
		!value.podName ||
		!value.serviceName ||
		!value.serviceAccountName ||
		!value.pvcName ||
		!value.networkPolicyName ||
		[
			value.podName,
			value.serviceName,
			value.serviceAccountName,
			value.pvcName,
			value.networkPolicyName,
			value.secretName,
		].some((name) => name !== value.resourceName) ||
		!/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(value.imageDigest) ||
		Object.keys(value.authorizedIngressSelector).length === 0 ||
		Object.values(value.authorizedIngressSelector).some((item) => !item) ||
		!Number.isSafeInteger(value.containerPort) ||
		value.containerPort < 1 ||
		value.containerPort > 65535 ||
		!value.workspaceMountPath.startsWith("/") ||
		// The Host requires a normalized data directory below this mount.
		value.workspaceMountPath === "/" ||
		posix.normalize(value.workspaceMountPath) !== value.workspaceMountPath ||
		value.workspaceMountPath.endsWith("/") ||
		value.workspaceMountPath === "/tmp" ||
		value.workspaceMountPath.startsWith("/tmp/") ||
		!value.egress ||
		typeof value.egress !== "object" ||
		Array.isArray(value.egress) ||
		Object.keys(value.egress).some(
			(key) =>
				![
					"nativeEgress",
					"modelEgress",
					"connectionEgress",
					"nativeMetadataWorkerEgress",
					"fileExchangeEgress",
					"workspaceSnapshotEgress",
					"dnsEgress",
				].includes(key),
		)
	)
		throw new WorkloadKubernetesError("policy");
	validateNativeMetadataWorkerEgressV1(
		value.egress.nativeMetadataWorkerEgress,
		value.namespace,
	);
	if (
		value.egress.nativeMetadataWorkerEgress !== undefined &&
		// 排空（drain-only）allocation 的 runtime 为 null，无需检查 nativeMetadata 原点。
		value.runtime !== null &&
		!isNativeMetadataWorkerOriginV1(value.runtime.nativeMetadataWorkerOrigin)
	)
		throw new WorkloadKubernetesError("policy");
	// #3289：文件交换 egress 只随部署 origin 出现，只有一条且端口等于 origin 端口；
	// Runtime 输入不能在没有该规则时注入 origin，也不能借另一个端口扩大规则。
	if (
		value.runtime !== null &&
		!isWorkloadFileExchangeEgressCurrentV1(
			value.runtime.fileExchange?.origin,
			value.egress.fileExchangeEgress,
		)
	)
		throw new WorkloadKubernetesError("policy");
	if (
		value.egress.nativeEgress &&
		(value.runtime?.custom ||
			(value.desiredState === "running" && value.runtime === null))
	)
		throw new WorkloadKubernetesError("policy");
	if (
		value.egress.nativeEgress?.mode === "public-web" &&
		(!value.runtime?.transport ||
			!supportsPaseoSessionBrowser(value.runtime.driver) ||
			value.runtime.textOnly ||
			value.workspaceSnapshotProjection ||
			!value.runtime.browserWorkloadRevision ||
			!value.runtime.sessionScopeAttestation)
	)
		throw new WorkloadKubernetesError("policy");
	// Rejects any destination the shared Agent-level compiler would reject.
	workloadEgressRulesV1(value.egress);
	if (value.workspaceSnapshotProjection)
		requireWorkspaceSnapshotEgressV1(value.egress.workspaceSnapshotEgress);
	if (
		value.egress.workspaceSnapshotEgress !== undefined &&
		value.workspaceSnapshotProjection === undefined
	)
		throw new WorkloadKubernetesError("policy");
	// 排空（drain-only）allocation 的 runtime 允许为 null（旧 payload 形状）：
	// cleanup 和 control-mode observe 在 stopped 状态下只需沙箱身份标签，
	// 不依赖模型配置字段。创建资源的入口另行要求 runtime 非空。
	if (value.runtime !== null) {
		validateRuntimeInput(value.runtime);
	}
	validateSessionRuntimePlacementV1(value.sessionRuntimePlacement);
	if (
		value.sessionRuntimePlacement !== undefined &&
		(value.sessionRuntimePlacement.compute !== "acs" ||
			value.sessionRuntimePlacement.architecture !== "amd64" ||
			value.podController ||
			(value.desiredState === "running" &&
				(value.runtime?.driver !== "codex" ||
					value.runtime?.custom ||
					value.runtime.transport !== "paseo-sdk-pod")) ||
			(value.codexSessionExecutor?.placement !== undefined &&
				(value.codexSessionExecutor.placement.runtimeClassName ||
					value.codexSessionExecutor.placement.architecture !== "amd64")))
	)
		throw new WorkloadKubernetesError("policy");
	if (value.codexSessionExecutor !== undefined) {
		validateCodexSessionExecutorPolicyV1(value.codexSessionExecutor);
		const binding = value.runtime?.sessionExecutor?.binding;
		if (
			!binding ||
			value.workspaceMountPath !== "/workspace" ||
			value.containerPort === 8068 ||
			value.containerPort === 8070 ||
			stableJson(binding) !==
				stableJson(
					createCodexSessionExecutorBindingV1({
						namespace: value.namespace,
						podName: value.podName,
						agentId: value.agentId,
						conversationId: value.sessionId,
						sessionGeneration: value.generation,
						sandboxId: value.sandboxId,
						resourceFence: value.resourceFence,
						imageDigest: value.imageDigest,
					}),
				)
		)
			throw new WorkloadKubernetesError("policy");
	} else if (value.runtime?.sessionExecutor !== undefined) {
		throw new WorkloadKubernetesError("policy");
	}
}

function validateAllocation(value: SessionSandboxAllocationV1) {
	if (
		!value.principal?.id ||
		(value.principal.kind !== "user" &&
			value.principal.kind !== "application") ||
		!value.channelId
	)
		throw new WorkloadKubernetesError("policy");
	validateResourceInput(value);
}

const requiredRuntimeInputKeys = [
	"driver",
	"grantIssuer",
	"grantKeyId",
	"grantPublicKey",
	"modelConfiguration",
	"serviceToken",
	"workerId",
];
const optionalRuntimeInputKeys = [
	"browserWorkloadRevision",
	"archiveReadinessWorkloadRevision",
	"textOnly",
	"transport",
	"companionCpuLimitPercent",
	"providerBinding",
	"codexContainerBoundaryEnabled",
	"codexContainerBoundaryAttestation",
	"sessionScopeAttestation",
	"custom",
	"fileExchange",
	"nativeMetadataWorkerOrigin",
	"sessionExecutor",
];

function validateRuntimeInput(runtime: SessionSandboxRuntimeInputV1) {
	try {
		const keys = Object.keys(runtime);
		if (
			!runtime ||
			typeof runtime !== "object" ||
			!requiredRuntimeInputKeys.every((key) => keys.includes(key)) ||
			keys.some(
				(key) =>
					!requiredRuntimeInputKeys.includes(key) &&
					!optionalRuntimeInputKeys.includes(key),
			) ||
			!["codex", "claude", "acp", "pi"].includes(runtime.driver) ||
			(runtime.archiveReadinessWorkloadRevision !== undefined &&
				(!Number.isSafeInteger(runtime.archiveReadinessWorkloadRevision) ||
					runtime.archiveReadinessWorkloadRevision < 1)) ||
			(runtime.browserWorkloadRevision !== undefined &&
				(!Number.isSafeInteger(runtime.browserWorkloadRevision) ||
					runtime.browserWorkloadRevision < 1 ||
					!supportsPaseoSessionBrowser(runtime.driver) ||
					runtime.textOnly ||
					!runtime.transport ||
					!runtime.sessionScopeAttestation)) ||
			(runtime.companionCpuLimitPercent !== undefined &&
				(runtime.companionCpuLimitPercent !== 80 ||
					runtime.driver !== "acp" ||
					runtime.transport !== "paseo-sdk-pod")) ||
			(runtime.textOnly !== undefined &&
				(runtime.textOnly !== true ||
					runtime.driver !== "codex" ||
					runtime.transport !== "paseo-sdk-pod")) ||
			(runtime.transport !== undefined &&
				((runtime.transport !== "paseo-sdk" &&
					runtime.transport !== "paseo-sdk-pod") ||
					(runtime.driver !== "pi" &&
						!(
							(runtime.driver === "codex" ||
								runtime.driver === "claude" ||
								runtime.driver === "acp") &&
							runtime.transport === "paseo-sdk-pod"
						)) ||
					(runtime.driver === "codex" &&
						(runtime.sessionExecutor !== undefined ||
							runtime.codexContainerBoundaryEnabled !== undefined ||
							runtime.codexContainerBoundaryAttestation !== undefined)) ||
					runtime.custom !== undefined ||
					(runtime.providerBinding !== undefined &&
						(!supportsPaseoSessionBrowser(runtime.driver) ||
							!isDeepStrictEqual(
								runtime.providerBinding.runtimeDriverBinding,
								resolveProviderRegistration(
									runtime.driver === "acp" ? "opencode" : runtime.driver,
									"paseo-sdk-pod",
								).runtimeDriverBinding,
							))))) ||
			![runtime.workerId, runtime.grantKeyId, runtime.grantIssuer].every(
				(item) => typeof item === "string" && runtimeTextPattern.test(item),
			) ||
			typeof runtime.grantPublicKey !== "string" ||
			!runtime.grantPublicKey.startsWith("-----BEGIN PUBLIC KEY-----") ||
			// Only the derived per-Sandbox token shape (32-byte HMAC, base64url).
			typeof runtime.serviceToken !== "string" ||
			!sessionSandboxTokenPattern.test(runtime.serviceToken) ||
			typeof runtime.modelConfiguration !== "string" ||
			(runtime.nativeMetadataWorkerOrigin !== undefined &&
				!isNativeMetadataWorkerOriginV1(runtime.nativeMetadataWorkerOrigin)) ||
			(runtime.codexContainerBoundaryEnabled !== undefined &&
				typeof runtime.codexContainerBoundaryEnabled !== "boolean") ||
			(runtime.codexContainerBoundaryAttestation !== undefined &&
				(!runtime.codexContainerBoundaryEnabled ||
					typeof runtime.codexContainerBoundaryAttestation !== "string" ||
					!/^[A-Za-z0-9_-]{43}$/.test(
						runtime.codexContainerBoundaryAttestation,
					))) ||
			// SDK-managed Codex uses the ordinary Session scope; Native Codex
			// retains its dedicated isolation binding.
			(runtime.sessionScopeAttestation !== undefined &&
				((runtime.driver === "codex" &&
					runtime.transport !== "paseo-sdk-pod") ||
					typeof runtime.sessionScopeAttestation !== "string" ||
					!/^[A-Za-z0-9_-]{43}$/.test(runtime.sessionScopeAttestation))) ||
			(runtime.driver === "codex" &&
				runtime.transport === "paseo-sdk-pod" &&
				(typeof runtime.sessionScopeAttestation !== "string" ||
					!/^[A-Za-z0-9_-]{43}$/.test(runtime.sessionScopeAttestation))) ||
			(runtime.codexContainerBoundaryEnabled === true &&
				(typeof runtime.codexContainerBoundaryAttestation !== "string" ||
					!/^[A-Za-z0-9_-]{43}$/.test(
						runtime.codexContainerBoundaryAttestation,
					))) ||
			(runtime.fileExchange !== undefined &&
				(!runtime.fileExchange ||
					typeof runtime.fileExchange !== "object" ||
					Object.keys(runtime.fileExchange).sort().join(",") !==
						"origin,serviceToken" ||
					!isFileExchangeOriginV1(runtime.fileExchange.origin) ||
					// 只接受本 Sandbox 派生值的形状（32 字节 HMAC，base64url），且不能复用传输 token。
					typeof runtime.fileExchange.serviceToken !== "string" ||
					!sessionSandboxTokenPattern.test(runtime.fileExchange.serviceToken) ||
					runtime.fileExchange.serviceToken === runtime.serviceToken))
		)
			throw new Error();
		if (runtime.sessionExecutor !== undefined) {
			if (
				!runtime.sessionExecutor ||
				Object.keys(runtime.sessionExecutor).sort().join(",") !==
					"attestation,binding" ||
				runtime.driver !== "codex" ||
				runtime.custom !== undefined ||
				runtime.codexContainerBoundaryEnabled === true ||
				runtime.codexContainerBoundaryAttestation !== undefined
			)
				throw new Error();
			verifyCodexSessionExecutorBindingV1(
				runtime.sessionExecutor.binding,
				runtime.sessionExecutor.attestation,
				runtime.serviceToken,
			);
		}
		if (runtime.custom !== undefined) {
			if (
				!Array.isArray(runtime.custom.secretRefs) ||
				runtime.custom.secretRefs.length === 0 ||
				new Set(runtime.custom.secretRefs.map((ref) => ref.name)).size !==
					runtime.custom.secretRefs.length ||
				runtime.custom.secretRefs.some(
					(ref) =>
						ref.ownerType !== "agent-owner" ||
						!ref.agentId ||
						!ref.secretId ||
						!ref.name,
				)
			)
				throw new Error();
			return;
		}
		// Keyless V4 only: static model credentials are never projected here.
		const configuration = RuntimeModelConfigurationV4Schema.parse(
			JSON.parse(runtime.modelConfiguration),
		);
		const protocol =
			runtime.driver === "codex"
				? "openai-responses-v1"
				: "anthropic-messages-v1";
		if (
			configuration.modelOptions.some((option) => option.protocol !== protocol)
		)
			throw new Error();
	} catch {
		throw new WorkloadKubernetesError("policy");
	}
}

/**
 * Session Sandboxes may reach native metadata only through the deployment-owned
 * Worker Service selector. IP/CIDR destinations are rejected so a Store claim
 * or generic model egress cannot widen this callback path.
 */
function validateNativeMetadataWorkerEgressV1(
	egress: SessionSandboxAllocationV1["egress"]["nativeMetadataWorkerEgress"],
	namespace: SessionSandboxAllocationV1["namespace"],
) {
	if (egress === undefined) return;
	if (
		!Array.isArray(egress) ||
		egress.length !== 1 ||
		!egress.every((entry) => {
			const destination = entry?.destination;
			const labels =
				destination &&
				typeof destination === "object" &&
				!Array.isArray(destination) &&
				"podLabels" in destination
					? destination.podLabels
					: undefined;
			return (
				entry?.port === 3004 &&
				destination !== null &&
				typeof destination === "object" &&
				!Array.isArray(destination) &&
				Object.keys(destination).sort().join(",") === "namespace,podLabels" &&
				"namespace" in destination &&
				destination.namespace === namespace &&
				labels !== null &&
				typeof labels === "object" &&
				!Array.isArray(labels) &&
				Object.keys(labels).every(
					(key) =>
						key === "app.kubernetes.io/component" ||
						key === "app.kubernetes.io/instance",
				) &&
				Object.keys(labels).length >= 1 &&
				Object.keys(labels).length <= 2 &&
				labels["app.kubernetes.io/component"] === "platform-worker" &&
				(labels["app.kubernetes.io/instance"] === undefined ||
					typeof labels["app.kubernetes.io/instance"] === "string") &&
				(labels["app.kubernetes.io/instance"] === undefined ||
					labels["app.kubernetes.io/instance"].length <= 63) &&
				(labels["app.kubernetes.io/instance"] === undefined ||
					/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(
						labels["app.kubernetes.io/instance"],
					))
			);
		})
	)
		throw new WorkloadKubernetesError("policy");
}

/** Runtime Host inputs; both credentials are references into this Sandbox's Secret. */
const archiveReadinessBindingEnvironment =
	"AGENT_INFRA_RUNTIME_ARCHIVE_READINESS_BINDING";

function runtimeEnvironment(
	allocation: SessionSandboxResourceInputV1,
	ownerEnvironmentNames?: readonly string[],
): V1EnvVar[] {
	// 排空（drain-only）allocation 的 runtime 为 null：stopped 状态不创建资源，无需环境变量。
	if (!allocation.runtime) return [];
	const { runtime } = allocation;
	const secretRef = (key: string) => ({
		secretKeyRef: { name: allocation.secretName, key, optional: false },
	});
	const platform = [
		...(runtime.archiveReadinessWorkloadRevision
			? [
					{
						name: archiveReadinessBindingEnvironment,
						value: JSON.stringify({
							workerId: runtime.workerId,
							agentId: allocation.agentId,
							workloadRevision: runtime.archiveReadinessWorkloadRevision,
							fence: allocation.resourceFence,
							imageDigest: allocation.imageDigest.split("@")[1],
						}),
					},
				]
			: []),
		...(runtime.browserWorkloadRevision
			? [
					{
						name: "AGENT_INFRA_RUNTIME_READINESS_BINDING",
						value: JSON.stringify({
							workerId: runtime.workerId,
							agentId: allocation.agentId,
							workloadRevision: runtime.browserWorkloadRevision,
							fence: allocation.resourceFence,
							imageDigest: allocation.imageDigest.split("@")[1],
						}),
					},
				]
			: []),
		{
			name: providerEvidenceEnv,
			value:
				!runtime.custom && runtime.providerBinding
					? JSON.stringify(runtime.providerBinding.evidence)
					: "",
		},
		{
			name: providerImageEnv,
			value: allocation.imageDigest.split("@")[1] ?? "",
		},
		...(allocation.skillHub
			? [
					{
						name: runtimeSkillHubBindingEnvironmentNameV1,
						value: JSON.stringify(allocation.skillHub),
					},
				]
			: []),
		{ name: "AGENT_INFRA_RUNTIME_AGENT_ID", value: allocation.agentId },
		{ name: "AGENT_INFRA_RUNTIME_WORKER_ID", value: runtime.workerId },
		{
			name: "AGENT_INFRA_RUNTIME_DATA_DIR",
			value: `${allocation.workspaceMountPath}/runtime`,
		},
		{ name: "PORT", value: String(allocation.containerPort) },
		{ name: "AGENT_INFRA_RUNTIME_GRANT_KEY_ID", value: runtime.grantKeyId },
		{
			name: "AGENT_INFRA_RUNTIME_GRANT_PUBLIC_KEY",
			value: runtime.grantPublicKey,
		},
		{ name: "AGENT_INFRA_RUNTIME_GRANT_ISSUER", value: runtime.grantIssuer },
		{
			name: "AGENT_INFRA_RUNTIME_SERVICE_TOKEN",
			valueFrom: secretRef("token"),
		},
		// #3276：origin 是非敏感字面量；token 只引用本 Sandbox Secret 中的派生值。
		...(runtime.fileExchange === undefined
			? []
			: [
					{
						name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_ORIGIN",
						value: runtime.fileExchange.origin,
					},
					{
						name: "AGENT_INFRA_RUNTIME_FILE_EXCHANGE_SERVICE_TOKEN",
						valueFrom: secretRef(sessionSandboxFileExchangeSecretKey),
					},
				]),
	];
	if (runtime.custom) {
		return [
			{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: runtime.driver },
			...platform,
			...(runtime.nativeMetadataWorkerOrigin === undefined
				? []
				: [
						{
							name: "AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_ORIGIN",
							value: runtime.nativeMetadataWorkerOrigin,
						},
						{
							name: "AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_SERVICE_TOKEN",
							valueFrom: secretRef("token"),
						},
					]),
			...(ownerEnvironmentNames ?? []).map((name) => ({
				name,
				valueFrom: secretRef(name),
			})),
		];
	}
	if (!runtime.modelConfiguration) throw new WorkloadKubernetesError("policy");
	return [
		...(runtime.textOnly ? [{ name: runtimeTextOnlyEnv, value: "true" }] : []),
		...(runtime.transport
			? [{ name: "AGENT_INFRA_RUNTIME_TRANSPORT", value: runtime.transport }]
			: []),
		{
			name: "AGENT_INFRA_RUNTIME_MODEL_CONFIG",
			valueFrom: secretRef("model-config"),
		},
		{ name: "AGENT_INFRA_RUNTIME_DRIVER", value: runtime.driver },
		...(runtime.sessionExecutor
			? [
					{
						name: "AGENT_INFRA_RUNTIME_ISOLATION_MODE",
						value: "session-executor",
					},
					{
						name: CODEX_SESSION_EXECUTOR_BINDING_ENV,
						valueFrom: secretRef(sessionExecutorBindingSecretKeyV1),
					},
					{
						name: CODEX_SESSION_EXECUTOR_ATTESTATION_ENV,
						valueFrom: secretRef(sessionExecutorAttestationSecretKeyV1),
					},
					...sessionExecutorPodEnvironmentV1(),
				]
			: []),
		...(runtime.driver === "codex" &&
		runtime.codexContainerBoundaryEnabled === true
			? [
					{
						name: "AGENT_INFRA_RUNTIME_ISOLATION_MODE",
						value: "container-boundary",
					},
					{
						name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ENABLED",
						value: "worker-v1",
					},
					{
						name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_SCOPE",
						// Kubernetes rejects NUL bytes in environment values. Keep the
						// scope injective while using only printable characters; the
						// same value is used when deriving the attestation.
						value: `${allocation.agentId}:${allocation.sessionId}`,
					},
					{
						name: "AGENT_INFRA_RUNTIME_CONTAINER_BOUNDARY_ATTESTATION",
						valueFrom: secretRef(
							sessionSandboxContainerBoundaryAttestationSecretKey,
						),
					},
				]
			: []),
		...(runtime.sessionScopeAttestation !== undefined
			? [
					{
						name: "AGENT_INFRA_RUNTIME_SESSION_SCOPE",
						value: `${allocation.agentId}:${allocation.sessionId}`,
					},
					{
						name: "AGENT_INFRA_RUNTIME_SESSION_SCOPE_ATTESTATION",
						valueFrom: secretRef(
							sessionSandboxSessionScopeAttestationSecretKey,
						),
					},
				]
			: []),
		...platform,
		...(runtime.nativeMetadataWorkerOrigin === undefined
			? []
			: [
					{
						name: "AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_ORIGIN",
						value: runtime.nativeMetadataWorkerOrigin,
					},
					{
						name: "AGENT_INFRA_RUNTIME_NATIVE_METADATA_WORKER_SERVICE_TOKEN",
						valueFrom: secretRef("token"),
					},
				]),
	];
}

const registeredPodUidEnvironment = "AGENT_INFRA_REGISTERED_SESSION_POD_UID";

function renderSessionSandboxResourcesV1(
	allocation: SessionSandboxResourceInputV1,
	archiveOwnerEnvironmentNames?: readonly string[],
): SessionSandboxResourceSetV1 {
	const skillMount =
		allocation.skillHub && !allocation.skillDeliveryImage
			? skillHubVolumeMountV1({
					skillGenerationId: allocation.skillHub.generationId,
				})
			: null;
	const custom =
		archiveOwnerEnvironmentNames === undefined
			? customSecretMaterializations.get(allocation)
			: undefined;
	if (
		allocation.desiredState === "running" &&
		allocation.runtime?.custom &&
		!custom &&
		archiveOwnerEnvironmentNames === undefined
	)
		throw new WorkloadKubernetesError("policy");
	if (
		custom &&
		(Object.keys(custom.data).some(
			(name) =>
				!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
				name.startsWith("AGENT_INFRA_") ||
				[
					"token",
					"model-config",
					sessionSandboxFileExchangeSecretKey,
					sessionExecutorBindingSecretKeyV1,
					sessionExecutorAttestationSecretKeyV1,
				].includes(name),
		) ||
			!custom.environmentNames.every((name) =>
				Object.hasOwn(custom.data, name),
			) ||
			new Set(custom.environmentNames).size !== custom.environmentNames.length)
	)
		throw new WorkloadKubernetesError("policy");
	const runtimeEnv = runtimeEnvironment(
		allocation,
		archiveOwnerEnvironmentNames ?? custom?.environmentNames,
	);
	if (
		allocation.desiredState === "running" &&
		(allocation.connectionConsumerSnapshot === null ||
			allocation.connectionInstallationRevision === null ||
			Object.keys(allocation.env ?? {}).some(
				isRuntimeConnectionEnvironmentV1,
			) ||
			// Owner env cannot shadow or add platform Runtime inputs.
			Object.keys(allocation.env ?? {}).some(
				(name) =>
					name.startsWith("AGENT_INFRA_") ||
					(allocation.runtime?.sessionExecutor &&
						name.startsWith("CODEX_EXEC_SERVER")) ||
					runtimeEnv.some((entry) => entry.name === name),
			))
	)
		throw new WorkloadKubernetesError("policy");
	const connection = runtimeConnectionConsumerProjectionV1(
		allocation.desiredState === "running"
			? allocation.connectionConsumerSnapshot
			: undefined,
		allocation.desiredState === "running"
			? allocation.connectionInstallationRevision
			: undefined,
		undefined,
		allocation.desiredState === "running"
			? allocation.connectionInstallationOAuthPublication
			: undefined,
	);
	const resourceLabels = { ...labels(allocation) };
	const account: V1ServiceAccount = {
		apiVersion: "v1",
		kind: "ServiceAccount",
		metadata: metadata(allocation, allocation.serviceAccountName),
		automountServiceAccountToken: false,
	};
	const pvc: V1PersistentVolumeClaim = {
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: metadata(allocation, allocation.pvcName),
		spec: {
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: allocation.storageSize } },
			storageClassName: allocation.storageClassName,
		},
	};
	const policy: V1NetworkPolicy = {
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: {
			...metadata(allocation, allocation.networkPolicyName),
			annotations: {
				...metadata(allocation, allocation.networkPolicyName).annotations,
				...nativeEgressPolicyAnnotationsV1(allocation.egress.nativeEgress),
			},
		},
		spec: {
			podSelector: { matchLabels: resourceLabels },
			policyTypes: ["Ingress", "Egress"],
			ingress: [
				{
					_from: [
						{
							podSelector: {
								matchLabels: allocation.authorizedIngressSelector,
							},
						},
					],
					ports: [{ protocol: "TCP", port: allocation.containerPort }],
				},
			],
			// Same compiled allowlist as the Agent-level Workload; empty denies all.
			egress: workloadEgressRulesV1(allocation.egress),
		},
	};
	const pod: V1Pod = {
		apiVersion: "v1",
		kind: "Pod",
		metadata: {
			...metadata(allocation, allocation.podName),
			annotations: {
				...metadata(allocation, allocation.podName).annotations,
				...connection.annotations,
			},
		},
		spec: {
			serviceAccountName: allocation.serviceAccountName,
			automountServiceAccountToken: false,
			// Other Sandboxes' Service addresses are not injected into this one.
			enableServiceLinks: false,
			...(allocation.runtime?.sessionExecutor
				? {
						shareProcessNamespace: false,
						hostPID: false,
						hostIPC: false,
						hostNetwork: false,
					}
				: {}),
			restartPolicy: "Always",
			...workloadImagePullSpecV1(allocation.imagePullSecretName),
			// Same non-root identity as the Agent-level Workload (#1466).
			securityContext: {
				...agentPodSecurityContext(),
				// Re-mounting an initialized PVC must preserve the Runtime's 0700
				// private directories rather than recursively adding group access.
				fsGroupChangePolicy: "OnRootMismatch",
			},
			containers: [
				{
					name: sessionSandboxRuntimeContainerName,
					image: allocation.imageDigest,
					imagePullPolicy: "IfNotPresent",
					resources: structuredClone(allocation.resources),
					ports: [{ containerPort: allocation.containerPort, protocol: "TCP" }],
					env: [
						...Object.entries(allocation.env ?? {}).map(([name, value]) => ({
							name,
							value,
						})),
						...(allocation.runtime
							? [
									{
										name: registeredPodUidEnvironment,
										valueFrom: {
											fieldRef: { apiVersion: "v1", fieldPath: "metadata.uid" },
										},
									},
								]
							: []),
						...runtimeEnv,
						...connection.env,
					],
					volumeMounts: [
						...(skillMount ? [{ ...skillMount, name: "skill-hub" }] : []),
						...connection.volumeMounts,
						{ name: "workspace", mountPath: allocation.workspaceMountPath },
						{ name: runtimeTmpVolume.name, mountPath: "/tmp" },
					],
					// In-cluster plaintext (ADR-0020); NetworkPolicy admits only the Worker.
					readinessProbe: {
						httpGet: {
							scheme: "HTTP",
							path: "/healthz",
							port: allocation.containerPort,
						},
						// A one-second probe bounds the kubelet readiness edge without
						// weakening the health contract. Existing Pods with the former
						// five-second period are accepted by podSpecMatches below and
						// remain under the existing fenced lifecycle.
						periodSeconds: 1,
					},
					securityContext: agentContainerSecurityContext(),
				},
			],
			volumes: [
				...(skillMount
					? [
							{
								name: "skill-hub",
								persistentVolumeClaim: {
									claimName: `${workloadResourceNameV1(allocation.agentId)}-data`,
									readOnly: true,
								},
							},
						]
					: []),
				...connection.volumes,
				{
					name: "workspace",
					...(allocation.checkpoint
						? {
								emptyDir: {
									sizeLimit: String(allocation.checkpoint.volumeBytes),
								},
							}
						: { persistentVolumeClaim: { claimName: allocation.pvcName } }),
				},
				structuredClone(runtimeTmpVolume),
			],
		},
	};
	if (allocation.podController && pod.spec) {
		if (!allocation.corePlacement) throw new WorkloadKubernetesError("policy");
		Object.assign(
			pod.spec,
			agentWorkloadPodPlacementV1(allocation.corePlacement),
		);
	}
	const skillProjection = skillHubDeliveryProjectionV1(
		allocation.skillHub,
		allocation.skillDeliveryImage,
	);
	if (skillProjection && pod.spec)
		pod.spec = applyWorkspaceSnapshotProjectionV1(pod.spec, skillProjection);
	if (allocation.workspaceSnapshotProjection) {
		if (!pod.spec) throw new WorkloadKubernetesError("policy");
		pod.spec = applyWorkspaceSnapshotProjectionV1(
			pod.spec,
			allocation.workspaceSnapshotProjection,
		);
	}
	let companion: V1Container | undefined;
	let codexProjectMount: V1VolumeMount | undefined;
	if (allocation.runtime?.transport === "paseo-sdk-pod") {
		if (!pod.spec) throw new WorkloadKubernetesError("policy");
		if (!allocation.podController && allocation.piSessionPlacement)
			Object.assign(
				pod.spec,
				agentWorkloadPodPlacementV1(allocation.piSessionPlacement),
			);
		const runtime = allocation.runtime;
		const provider = runtime.driver === "acp" ? "opencode" : runtime.driver;
		const { paseoStdioCandidate } = RuntimeModelConfigurationV4Schema.parse(
			JSON.parse(runtime.modelConfiguration),
		);
		if (allocation.namespace === "agent-infra" && provider === "codex") {
			if (
				allocation.desiredState === "running" &&
				(paseoStdioCandidate || !runtime.archiveReadinessWorkloadRevision)
			)
				throw new WorkloadKubernetesError("policy");
			// Use the Pod's actual namespace. The Host checks the projected image
			// against the existing workload binding before opening the SDK.
			pod.spec.containers[0]?.env?.push({
				name: "AGENT_INFRA_RUNTIME_NAMESPACE",
				valueFrom: {
					fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" },
				},
			});
		}
		companion = addPiCompanion(
			pod.spec,
			"workspace",
			allocation.resources,
			provider,
			runtime.companionCpuLimitPercent,
		);
		if (
			allocation.namespace === "agent-infra-preview-p3" &&
			paseoStdioCandidate?.sourceCommit &&
			paseoStdioCandidate.provider === provider &&
			runtime.sessionScopeAttestation
		) {
			const action = PaseoReadOnlyConnectionActionV1Schema.safeParse(
				allocation.paseoReadOnlyConnectionAction,
			);
			if (action.success && allocation.desiredState === "running")
				pod.spec.containers[0]?.env?.push({
					name: paseoReadOnlyConnectionActionEnv,
					value: JSON.stringify(action.data),
				});
			const mount = { name: "paseo-stdio", mountPath: "/run/paseo-stdio" };
			const subPath = "session";
			pod.spec.volumes?.push({
				name: mount.name,
				emptyDir: { medium: "Memory", sizeLimit: "1Mi" },
			});
			// Retain the launch mount on control reads of this p3 Pod, even when
			// the control allocation has no current action input.
			companion.volumeMounts?.push({ ...mount, subPath });
			pod.spec.initContainers = [
				...(pod.spec.initContainers ?? []),
				{
					name: "paseo-stdio-init",
					image: allocation.imageDigest,
					imagePullPolicy: "IfNotPresent",
					command: ["/usr/local/bin/node", "--disable-sigusr1", "-e"],
					args: [
						`const fs = require("node:fs");
const path = "${mount.mountPath}/${subPath}";
fs.mkdirSync(path, { mode: 0o700, recursive: true });
const stat = fs.lstatSync(path);
if (!stat.isDirectory() || stat.uid !== 1000 || (stat.mode & 0o777) !== 0o700) process.exit(1);`,
					],
					resources: structuredClone(allocation.resources),
					securityContext: agentContainerSecurityContext(),
					volumeMounts: [mount],
				},
			];
		}
	}
	if (allocation.maintenanceView) {
		const nativeProject = nativeProjectTemplate(allocation.runtime);
		const host = pod.spec?.containers.find(
			(container) => container.name === "runtime",
		);
		const consumer = nativeProject ? host : companion;
		if (!consumer?.volumeMounts || !pod.spec?.volumes)
			throw new WorkloadKubernetesError("policy");
		pod.spec.volumes.push({
			name: "deployment-view",
			persistentVolumeClaim: {
				claimName: maintenanceViewClaim(allocation.agentId),
			},
		});
		const mount = {
			name: "deployment-view",
			mountPath: nativeProject
				? "/opt/agent/deployment-view/published/files"
				: "/opt/agent/deployment-view",
			subPath: nativeProject
				? `${allocation.sandboxId}/${nativeProject}-project`
				: allocation.sandboxId,
			readOnly: true,
		};
		if (nativeProject === "codex" && !companion) {
			mount.mountPath = codexDeploymentProjectDirectory(
				codexConversationKey({
					agentId: allocation.agentId,
					conversationId: allocation.sessionId,
					sessionGeneration: allocation.generation,
				}),
			);
			codexProjectMount = mount;
		}
		consumer.volumeMounts.push(mount);
		if (
			(nativeProject === "opencode" || nativeProject === "codex") &&
			companion
		) {
			if (!companion.volumeMounts) throw new WorkloadKubernetesError("policy");
			companion.volumeMounts.push({ ...mount });
		}
		if (nativeProject && (nativeProject !== "codex" || companion))
			consumer.env?.push({
				name: `AGENT_INFRA_${nativeProject.toUpperCase()}_PROJECT_INSTRUCTIONS`,
				value: "true",
			});
		if (nativeProject === "codex" && companion) {
			if (!host?.volumeMounts || !companion.volumeMounts)
				throw new WorkloadKubernetesError("policy");
			// The native scanner sees this private catalog separately from the launch credentials.
			const catalog = {
				name: "codex-skill-catalog",
				mountPath: piPodPaths.codexSkills,
			};
			host.volumeMounts.push(catalog);
			companion.volumeMounts.push({ ...catalog, readOnly: true });
			pod.spec.volumes.push({
				name: catalog.name,
				emptyDir: { medium: "Memory", sizeLimit: "1Mi" },
			});
		}
		if (allocation.runtime?.driver === "pi" && companion) {
			if (!host?.volumeMounts) throw new WorkloadKubernetesError("policy");
			host.volumeMounts.push({ ...mount });
		}
	}

	if (allocation.runtime?.sessionExecutor && allocation.codexSessionExecutor) {
		if (!pod.spec) throw new WorkloadKubernetesError("policy");
		const projection = sessionExecutorPodProjectionV1({
			binding: allocation.runtime.sessionExecutor.binding,
			policy: allocation.codexSessionExecutor,
		});
		Object.assign(pod.spec, projection.placement);
		projection.executor.volumeMounts?.push(
			...(codexProjectMount ? [{ ...codexProjectMount }] : []),
			...(skillMount ? [{ ...skillMount, name: "skill-hub" }] : []),
			...[...(skillProjection?.containerMounts.values() ?? [])].flat(),
			...[
				...(allocation.workspaceSnapshotProjection?.containerMounts.values() ??
					[]),
			].flat(),
		);
		pod.spec.initContainers = [
			...(pod.spec.initContainers ?? []),
			projection.init,
		];
		pod.spec.containers.push(projection.executor);
		pod.spec.volumes?.push(projection.volume);
		if (allocation.executorDrainIdentity) {
			const host = pod.spec.containers[0];
			if (!host || !pod.spec.volumes)
				throw new WorkloadKubernetesError("policy");
			pod.spec.volumes.push(
				...executorStartupPodProjectionV1(
					allocation.runtime.sessionExecutor.binding,
					allocation.runtime.grantPublicKey,
					projection.init,
					host,
					projection.executor,
					allocation.executorInstance?.startupRef,
				),
			);
		}
	}
	const oauth = oauthProvisioning(allocation);
	if (oauth && allocation.connectionInstallBootstrap)
		throw new WorkloadKubernetesError("policy");
	if (oauth && pod.spec) {
		const base = `${allocation.workspaceMountPath}/runtime/codex-driver.json.native/conversations/standard-mcp-oauth`;
		const runtime = pod.spec.containers[0];
		if (!runtime) throw new WorkloadKubernetesError("policy");
		runtime.env?.push(
			{ name: "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_PROVISIONED", value: "v1" },
			...(oauth.input.bindingRead
				? [
						{
							name: "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_BINDING_READ",
							value: "ep1060-v1",
						},
					]
				: []),
			{
				name: "AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_FILE",
				value: `${base}/bootstrap/configuration.json`,
			},
			{
				name: "AGENT_INFRA_RUNTIME_PRINCIPAL",
				value: JSON.stringify(oauth.input.principal),
			},
			{ name: "AGENT_INFRA_RUNTIME_SANDBOX_ID", value: allocation.sandboxId },
			{ name: "AGENT_INFRA_RUNTIME_SESSION_ID", value: allocation.sessionId },
			{
				name: "AGENT_INFRA_RUNTIME_SESSION_GENERATION",
				value: String(allocation.generation),
			},
			...(runtime.env?.some((e) => e.name === "AGENT_INFRA_RUNTIME_POD_UID")
				? []
				: [
						{
							name: "AGENT_INFRA_RUNTIME_POD_UID",
							valueFrom: {
								fieldRef: { apiVersion: "v1", fieldPath: "metadata.uid" },
							},
						},
					]),
		);
		runtime.ports?.push({
			name: "oauth",
			containerPort: oauth.port,
			protocol: "TCP",
		});
		runtime.volumeMounts?.push(
			{
				name: "runtime-oauth-private",
				mountPath: `${base}/bootstrap`,
				subPath: "bootstrap",
				readOnly: true,
			},
			{
				name: "runtime-oauth-private",
				mountPath: `${base}/tls`,
				subPath: "tls",
				readOnly: true,
			},
		);
		pod.spec.volumes?.push(
			{
				name: "runtime-oauth-private",
				emptyDir: { medium: "Memory", sizeLimit: "128Ki" },
			},
			{
				name: "runtime-oauth-tls-source",
				secret: {
					secretName: oauth.input.tlsSecretRef.name,
					optional: true,
					defaultMode: 0o440,
					items: [
						{ key: oauth.input.tlsSecretRef.certKey, path: "server.crt" },
						{ key: oauth.input.tlsSecretRef.keyKey, path: "server.key" },
					],
				},
			},
			{
				name: "runtime-oauth-callback-source",
				secret: {
					secretName: oauth.input.callbackAuthSecretRef.name,
					optional: true,
					defaultMode: 0o440,
					items: [
						{
							key: oauth.input.callbackAuthSecretRef.key,
							path: "callback.auth",
						},
					],
				},
			},
		);
		pod.spec.initContainers = [
			...(pod.spec.initContainers ?? []),
			{
				name: "runtime-oauth-provision",
				image: allocation.imageDigest,
				imagePullPolicy: "IfNotPresent",
				command: ["/bin/sh", "-ec"],
				args: [
					"ulimit -S -c 0\nulimit -H -c 0\nexec /usr/local/bin/node --disable-sigusr1 /app/dist/runtime-oauth-provisioning-cli.mjs",
				],
				env: [
					...(oauth.input.bindingRead
						? [
								{
									name: "AGENT_INFRA_RUNTIME_OAUTH_REGISTRATION",
									value: JSON.stringify(oauth.input.bindingRead.descriptor),
								},
							]
						: []),
					{
						name: "AGENT_INFRA_RUNTIME_OAUTH_PROVISIONING",
						value: JSON.stringify({
							schemaVersion: 1,
							agentId: allocation.agentId,
							sessionId: allocation.sessionId,
							principal: oauth.input.principal,
							sandboxId: allocation.sandboxId,
							sessionGeneration: allocation.generation,
							configuration: oauth.configuration,
						}),
					},
					{
						name: "AGENT_INFRA_RUNTIME_DATA_DIR",
						value: `${allocation.workspaceMountPath}/runtime`,
					},
				],
				resources: structuredClone(allocation.resources),
				securityContext: agentContainerSecurityContext(),
				volumeMounts: [
					...(oauth.input.bindingRead
						? [
								{
									name: "runtime-oauth-registration-source",
									mountPath: "/oauth-source-registration",
									readOnly: true,
								},
							]
						: []),
					{ name: "workspace", mountPath: allocation.workspaceMountPath },
					{ name: "runtime-oauth-private", mountPath: "/oauth-private" },
					{
						name: "runtime-oauth-tls-source",
						mountPath: "/oauth-source-tls",
						readOnly: true,
					},
					{
						name: "runtime-oauth-callback-source",
						mountPath: "/oauth-source-callback",
						readOnly: true,
					},
				],
			},
		];
		if (oauth.input.bindingRead)
			pod.spec.volumes?.push({
				name: "runtime-oauth-registration-source",
				secret: {
					secretName: oauth.input.bindingRead.serviceAuthSecretRef.name,
					optional: true,
					defaultMode: 0o440,
					items: [
						{
							key: oauth.input.bindingRead.serviceAuthSecretRef.key,
							path: "registration.auth",
						},
					],
				},
			});
		policy.spec?.ingress?.push(
			{
				_from: [
					{
						podSelector: { matchLabels: allocation.authorizedIngressSelector },
					},
				],
				ports: [{ protocol: "TCP", port: oauth.port }],
			},
			{
				_from: [{ podSelector: { matchLabels: oauth.input.apiSelector } }],
				ports: [{ protocol: "TCP", port: oauth.port }],
			},
		);
	}
	const secret: V1Secret = {
		apiVersion: "v1",
		kind: "Secret",
		metadata: metadata(allocation, allocation.secretName),
		type: "Opaque",
		immutable: true,
		// runtime 为 null 只出现在排空 #1481（按 Sandbox 投影 Runtime 输入）之前准备的来源：
		// 当时不创建 Runtime Secret。这里的无数据 Secret 只保持资源集合的形状，不会被创建；
		// observe（control）与 cleanup 对这类来源允许 Secret 不存在（#2885）。
		...(allocation.runtime && archiveOwnerEnvironmentNames === undefined
			? {
					data: {
						token: Buffer.from(allocation.runtime.serviceToken).toString(
							"base64",
						),
						...(allocation.runtime.modelConfiguration
							? {
									"model-config": Buffer.from(
										allocation.runtime.modelConfiguration,
									).toString("base64"),
								}
							: {}),
						...(allocation.runtime.fileExchange
							? {
									[sessionSandboxFileExchangeSecretKey]: Buffer.from(
										allocation.runtime.fileExchange.serviceToken,
									).toString("base64"),
								}
							: {}),
						...(allocation.runtime.codexContainerBoundaryAttestation
							? {
									[sessionSandboxContainerBoundaryAttestationSecretKey]:
										Buffer.from(
											allocation.runtime.codexContainerBoundaryAttestation,
										).toString("base64"),
								}
							: {}),
						...(allocation.runtime.sessionScopeAttestation
							? {
									[sessionSandboxSessionScopeAttestationSecretKey]: Buffer.from(
										allocation.runtime.sessionScopeAttestation,
									).toString("base64"),
								}
							: {}),
						...(allocation.runtime.sessionExecutor
							? {
									[sessionExecutorBindingSecretKeyV1]: Buffer.from(
										JSON.stringify(allocation.runtime.sessionExecutor.binding),
									).toString("base64"),
									[sessionExecutorAttestationSecretKeyV1]: Buffer.from(
										allocation.runtime.sessionExecutor.attestation,
									).toString("base64"),
								}
							: {}),
						...(custom
							? Object.fromEntries(
									Object.entries(custom.data).map(([name, value]) => [
										name,
										Buffer.from(value).toString("base64"),
									]),
								)
							: {}),
					},
				}
			: {}),
	};
	const service: V1Service = {
		apiVersion: "v1",
		kind: "Service",
		metadata: metadata(allocation, allocation.serviceName),
		spec: {
			type: "ClusterIP",
			selector: resourceLabels,
			ports: [
				{
					name: "runtime",
					port: allocation.containerPort,
					targetPort: allocation.containerPort,
				},
			],
		},
	};
	if (oauth)
		service.spec?.ports?.push({
			name: "oauth",
			port: oauth.port,
			targetPort: oauth.port,
		});
	if (allocation.connectionInstallBootstrap)
		projectSessionSandboxConnectionInstallV1(
			allocation.connectionInstallBootstrap,
			allocation,
			{ pod, policy, service, secret },
		);
	// The Secret precedes the Pod that references it; cleanup runs in reverse.
	if (allocation.sessionRuntimePlacement && pod.spec && pod.metadata) {
		const compute = acsPodMetadataV1("acs");
		pod.metadata.labels = { ...pod.metadata.labels, ...compute.labels };
		pod.metadata.annotations = {
			...pod.metadata.annotations,
			...compute.annotations,
		};
		Object.assign(
			pod.spec,
			agentWorkloadPodPlacementV1({
				...allocation.sessionRuntimePlacement,
				legacyUnplaced: "reject",
			}),
		);
	}
	if (allocation.checkpoint && pod.spec) {
		addWorkspaceCheckpointRestoreV1({
			settings: allocation.checkpoint,
			pod: pod.spec,
			namespace: allocation.namespace,
			sessionId: allocation.sessionId,
			sandboxId: allocation.sandboxId,
			sessionGeneration: allocation.generation,
			resourceFence: allocation.resourceFence,
			secretName: allocation.secretName,
			origin: allocation.runtime?.fileExchange?.origin,
		});
		return [account, policy, service, secret, pod];
	}
	return [account, pvc, policy, service, secret, pod];
}

export function sessionSandboxResourcesV1(
	allocation: SessionSandboxAllocationV1 & { checkpoint?: undefined },
): PvcSessionResources;
export function sessionSandboxResourcesV1(
	allocation: SessionSandboxAllocationV1 & {
		checkpoint: CheckpointPodSettingsV1;
	},
): CheckpointSessionResources;
export function sessionSandboxResourcesV1(
	allocation: SessionSandboxAllocationV1,
): SessionSandboxResourceSetV1;
export function sessionSandboxResourcesV1(
	allocation: SessionSandboxAllocationV1,
): SessionSandboxResourceSetV1 {
	validateAllocation(allocation);
	return renderSessionSandboxResourcesV1(allocation);
}

/** Image-only layout, including custom Sessions, without constructing or materializing a Secret. */
export function sessionSandboxImageProjectionV1(
	allocation: SessionSandboxAllocationV1,
) {
	validateAllocation(allocation);
	const containers: {
		kind: "main" | "init" | "sidecar";
		value: Pick<V1Container, "name" | "image" | "command" | "args">;
		sourceField: string;
	}[] = [
		{
			kind: "main",
			value: {
				name: sessionSandboxRuntimeContainerName,
				image: allocation.imageDigest,
			},
			sourceField: "imageDigest",
		},
	];
	if (allocation.checkpoint)
		containers.push({
			kind: "init",
			value: {
				name: checkpointRestoreContainerV1,
				image: allocation.checkpoint.initImage,
				command: checkpointRestoreCommandV1,
			},
			sourceField: "workspaceCheckpoint.initImage",
		});
	for (const [projection, sourceField] of [
		[
			skillHubDeliveryProjectionV1(
				allocation.skillHub,
				allocation.skillDeliveryImage,
			),
			"skillDeliveryImage",
		],
		[
			allocation.workspaceSnapshotProjection,
			"workspaceSnapshotResolver.project.policy.imageDigest",
		],
	] as const) {
		if (projection && projection.containerMounts.size > 0)
			for (const value of projection.initContainers)
				containers.push({ kind: "init", value, sourceField });
	}
	if (allocation.runtime?.transport === "paseo-sdk-pod")
		containers.push({
			kind: "sidecar",
			value: piCompanionImage(
				allocation.imageDigest,
				allocation.runtime.driver === "acp"
					? "opencode"
					: allocation.runtime.driver,
			),
			sourceField: "imageDigest",
		});
	if (allocation.runtime?.sessionExecutor && allocation.codexSessionExecutor) {
		const projection = sessionExecutorPodProjectionV1({
			binding: allocation.runtime.sessionExecutor.binding,
			policy: allocation.codexSessionExecutor,
		});
		containers.push(
			{
				kind: "init",
				value: projection.init,
				sourceField: "runtime.sessionExecutor.binding.imageDigest",
			},
			{
				kind: "sidecar",
				value: projection.executor,
				sourceField: "runtime.sessionExecutor.binding.imageDigest",
			},
		);
	}
	if (allocation.connectionInstallBootstrap)
		containers.push({
			kind: "init",
			value: connectionInstallInitializerV1(allocation.imageDigest),
			sourceField: "imageDigest (Connection installation bootstrap)",
		});
	else if (oauthProvisioning(allocation))
		containers.push({
			kind: "init",
			value: {
				name: "runtime-oauth-provision",
				image: allocation.imageDigest,
				command: ["/bin/sh", "-ec"],
				args: [
					"ulimit -S -c 0\nulimit -H -c 0\nexec /usr/local/bin/node --disable-sigusr1 /app/dist/runtime-oauth-provisioning-cli.mjs",
				],
			},
			sourceField: "imageDigest (validated oauthProvisioning)",
		});
	const names = new Set<string>();
	return containers.map(({ kind, value, sourceField }) => {
		if (
			names.has(value.name) ||
			typeof value.image !== "string" ||
			!/^[^\s@]+@(sha256:[a-f0-9]{64})$/.test(value.image)
		)
			throw new WorkloadKubernetesError("policy");
		names.add(value.name);
		return {
			kind,
			name: value.name,
			image: value.image,
			digest: value.image.slice(value.image.lastIndexOf("@") + 1),
			sourceField,
			entrypointSource:
				value.command === undefined && value.args === undefined
					? "image-default-unverified"
					: "pod-override",
			entrypointShapeHash: createHash("sha256")
				.update(JSON.stringify([value.command ?? null, value.args ?? null]))
				.digest("hex"),
		};
	});
}

/** Render the same six resource contract for an unclaimed reserve. */
export function sessionSandboxReserveResourcesV1(
	input: SessionSandboxResourceInputV1 & { checkpoint?: undefined },
): PvcSessionResources;
export function sessionSandboxReserveResourcesV1(
	input: SessionSandboxResourceInputV1,
): SessionSandboxResourceSetV1;
export function sessionSandboxReserveResourcesV1(
	input: SessionSandboxResourceInputV1,
): SessionSandboxResourceSetV1 {
	if (
		input.sessionRuntimePlacement !== undefined ||
		"principal" in input ||
		input.oauthProvisioning !== undefined ||
		"channelId" in input ||
		input.generation !== 1 ||
		input.resourceFence !== 1 ||
		input.desiredState !== "running" ||
		!input.runtime ||
		input.runtime.custom ||
		input.runtime.sessionExecutor !== undefined ||
		input.codexSessionExecutor !== undefined
	)
		throw new WorkloadKubernetesError("policy");
	validateResourceInput(input);
	return renderSessionSandboxResourcesV1(input);
}

/** Resource-only preparation seam. Production reserve admission stays closed until option B promotion is wired. */
export function sessionSandboxExecutorReserveResourcesV1(
	input: SessionSandboxResourceInputV1,
	startup: SessionSandboxReserveExecutorStartupV1,
): PvcSessionResources {
	if (
		input.checkpoint !== undefined ||
		input.sessionRuntimePlacement !== undefined ||
		"principal" in input ||
		"channelId" in input ||
		input.oauthProvisioning !== undefined ||
		input.generation !== 1 ||
		input.resourceFence !== 1 ||
		input.desiredState !== "running" ||
		input.runtime?.driver !== "codex" ||
		!input.runtime.sessionExecutor ||
		!input.codexSessionExecutor ||
		input.runtime.custom ||
		startup.schemaVersion !== 1 ||
		!startup.instance ||
		startup.startupRef !== startup.instance.startupRef ||
		startup.deadlineMs !== startup.instance.expiresAt ||
		(startup.instance &&
			(startup.instance.sandboxId !== input.sandboxId ||
				startup.instance.namespace !== input.namespace ||
				startup.instance.podName !== input.podName ||
				startup.instance.generation !== 1 ||
				startup.instance.resourceFence !== 1 ||
				startup.instance.bindingDigest !==
					codexSessionExecutorBindingDigestV1(
						input.runtime.sessionExecutor.binding,
					))) ||
		!Number.isSafeInteger(startup.deadlineMs) ||
		startup.deadlineMs <= 0 ||
		(startup.projection &&
			startup.projection.bindingDigest !==
				codexSessionExecutorBindingDigestV1(
					input.runtime.sessionExecutor.binding,
				))
	)
		throw new WorkloadKubernetesError("policy");
	const prepared = {
		...input,
		executorDrainIdentity: true as const,
		executorStartupDeadline: startup.deadlineMs,
		...(startup.instance ? { executorInstance: startup.instance } : {}),
	};
	validateResourceInput(prepared);
	const resources = renderSessionSandboxResourcesV1(prepared);
	if (resources.length !== 6) throw new WorkloadKubernetesError("policy");
	sandboxPod(resources).metadata = {
		...sandboxPod(resources).metadata,
		annotations: {
			...sandboxPod(resources).metadata?.annotations,
			[executorStartupDeadlineAnnotationV1]: String(startup.deadlineMs),
		},
	};
	return resources;
}

/** Same strict spec/identity checks used by the existing Session adapter. */
export function sessionSandboxResourceMatchesV1(
	current: KubernetesObject,
	expected: KubernetesObject,
	input: SessionSandboxResourceInputV1,
): boolean {
	return (
		current.kind === expected.kind &&
		current.metadata?.namespace === input.namespace &&
		current.metadata?.name === input.resourceName &&
		!!current.metadata.uid &&
		!!current.metadata.resourceVersion &&
		!current.metadata.deletionTimestamp &&
		Object.entries(expected.metadata?.labels ?? {}).every(
			([name, value]) => current.metadata?.labels?.[name] === value,
		) &&
		Object.entries(expected.metadata?.annotations ?? {}).every(
			([name, value]) => current.metadata?.annotations?.[name] === value,
		) &&
		owned(current, expected, input) &&
		resourceSpecMatches(current, expected)
	);
}

function pvcSpecMatches(
	current: KubernetesObject,
	expected: V1PersistentVolumeClaim,
) {
	const spec = (current as V1PersistentVolumeClaim).spec;
	const expectedStorageClass = expected.spec?.storageClassName;
	return (
		JSON.stringify(spec?.accessModes ?? []) ===
			JSON.stringify(expected.spec?.accessModes ?? []) &&
		spec?.resources?.requests?.storage ===
			expected.spec?.resources?.requests?.storage &&
		(expectedStorageClass === undefined ||
			spec?.storageClassName === expectedStorageClass)
	);
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, item]) => item !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function podSecurityContextMatches(
	current: V1PodSecurityContext | undefined,
	expected: V1PodSecurityContext | undefined,
) {
	const policy = current?.fsGroupChangePolicy;
	if (
		policy !== undefined &&
		policy !== "Always" &&
		policy !== expected?.fsGroupChangePolicy
	)
		return false;
	// Existing Pods finish under their fenced lifecycle; changing this mount-only
	// field must not replace a live Pod. Every other security field remains exact.
	return (
		stableJson({
			...current,
			fsGroupChangePolicy: expected?.fsGroupChangePolicy,
		}) === stableJson(expected ?? {})
	);
}

function volumeSourcePodMatches(current: V1Pod, expected: V1Pod) {
	const live = current.spec?.containers.find(
		(c) => c.name === sessionSandboxRuntimeContainerName,
	);
	const wanted = expected.spec?.containers.find(
		(c) => c.name === sessionSandboxRuntimeContainerName,
	);
	if (
		!live ||
		!wanted ||
		(current.spec?.shareProcessNamespace ?? false) !==
			(expected.spec?.shareProcessNamespace ?? false) ||
		stableJson(live.command ?? []) !== stableJson(wanted.command ?? []) ||
		stableJson(live.args ?? []) !== stableJson(wanted.args ?? []) ||
		stableJson(live.envFrom ?? []) !== stableJson(wanted.envFrom ?? [])
	)
		return false;
	return podSpecMatches(current, expected);
}

function compatibleArchiveReadinessPodSpec(
	current: V1PodSpec | undefined,
	expected: V1PodSpec | undefined,
) {
	const liveHost = current?.containers.find(
		({ name }) => name === sessionSandboxRuntimeContainerName,
	);
	if (
		!expected ||
		!liveHost ||
		liveHost.env?.some(
			({ name }) => name === archiveReadinessBindingEnvironment,
		)
	)
		return expected;
	// A retained pre-V2 Pod remains usable by existing operations. This
	// allowance cannot produce a V2 proof because that needs the Host binding.
	return {
		...expected,
		containers: expected.containers.map((container) =>
			container.name === sessionSandboxRuntimeContainerName
				? {
						...container,
						env: container.env?.filter(
							({ name }) => name !== archiveReadinessBindingEnvironment,
						),
					}
				: container,
		),
	};
}

function podSpecMatches(current: KubernetesObject, expected: V1Pod) {
	const acs = expected.metadata?.labels?.["alibabacloud.com/acs"] === "true";
	const annotations = current.metadata?.annotations;
	// Older ECI Pods may have no instance receipt. Any supplied IDs must agree.
	const hasInstanceId =
		annotations?.["k8s.aliyun.com/eci-instance-id"] !== undefined ||
		annotations?.["alibabacloud.com/instance-id"] !== undefined;
	if (
		(hasInstanceId ||
			(acs && (current as V1Pod).status?.phase === "Running")) &&
		!observedComputeInstanceIdV1(acs ? "acs" : "eci", annotations)
	)
		return false;
	if (
		!acs &&
		(current.metadata?.labels?.["alibabacloud.com/acs"] === "true" ||
			current.metadata?.labels?.["alibabacloud.com/compute-class"] !==
				undefined)
	)
		return false;
	if (acs) {
		const spec = (current as V1Pod).spec;
		const metadata = acsPodMetadataV1("acs");
		if (
			Object.entries(metadata.labels).some(
				([key, value]) => current.metadata?.labels?.[key] !== value,
			) ||
			current.metadata?.annotations?.[
				"network.alibabacloud.com/enable-network-policy-agent"
			] !== "true" ||
			agentWorkloadPlacementShapeV1(
				{ architecture: "amd64", compute: "acs", legacyUnplaced: "reject" },
				spec,
				true,
			) !== "placed"
		)
			return false;
		if (
			Object.entries(current.metadata?.annotations ?? {}).some(
				([key, value]) =>
					expected.metadata?.annotations?.[key] !== value &&
					!(
						(key === "topology.kubernetes.io/zone" ||
							key === "topology.kubernetes.io/region") &&
						value === current.metadata?.labels?.[key]
					) &&
					!isProviderPodAnnotationV1("acs:amd64", spec, key, value),
			)
		)
			return false;
	}
	if (
		current.metadata?.annotations?.[runtimeConnectionConsumerAnnotation] !==
		expected.metadata?.annotations?.[runtimeConnectionConsumerAnnotation]
	)
		return false;
	const originalSpec = (current as V1Pod).spec;
	const currentSpec =
		acs && originalSpec
			? {
					...originalSpec,
					containers: originalSpec.containers.map((container, index) => ({
						...container,
						resources: withoutAcsStorageDefaultV1(
							container.resources,
							expected.spec?.containers[index]?.resources,
						),
					})),
					...(originalSpec.initContainers
						? {
								initContainers: originalSpec.initContainers.map(
									(container, index) => ({
										...container,
										resources: withoutAcsStorageDefaultV1(
											container.resources,
											expected.spec?.initContainers?.[index]?.resources,
										),
									}),
								),
							}
						: {}),
				}
			: originalSpec;
	const expectedSpec = compatibleArchiveReadinessPodSpec(
		currentSpec,
		expected.spec,
	);
	const restore = expectedSpec?.initContainers?.find(
		({ name }) => name === checkpointRestoreContainerV1,
	);
	if (restore) {
		const actualRestore = currentSpec?.initContainers?.find(
			({ name }) => name === checkpointRestoreContainerV1,
		);
		if (
			!actualRestore ||
			actualRestore.terminationMessagePath !== restore.terminationMessagePath ||
			actualRestore.terminationMessagePolicy !==
				restore.terminationMessagePolicy
		)
			return false;
		for (const [actual, desired] of [
			[currentSpec?.containers[0], expectedSpec?.containers[0]],
			[actualRestore, restore],
		] as const) {
			for (const kind of ["requests", "limits"] as const) {
				const current = quantityRatio(
					actual?.resources?.[kind]?.["ephemeral-storage"] ?? "",
				);
				const expected = quantityRatio(
					desired?.resources?.[kind]?.["ephemeral-storage"] ?? "",
				);
				if (
					!current ||
					!expected ||
					current[0] * expected[1] !== expected[0] * current[1]
				)
					return false;
			}
		}
	}
	if (
		expectedSpec?.nodeSelector?.type === "virtual-kubelet" &&
		expectedSpec.containers.some(
			(container) =>
				container.name === piCompanionName ||
				container.name === "claude-paseo" ||
				container.name === "opencode-paseo",
		)
	) {
		const architecture = expectedSpec.nodeSelector["kubernetes.io/arch"];
		if (
			(architecture !== "amd64" && architecture !== "arm64") ||
			agentWorkloadPlacementShapeV1(
				{ architecture, legacyUnplaced: "reject" },
				currentSpec,
				true,
			) !== "placed"
		)
			return false;
	}
	if (
		expectedSpec?.containers.some(
			(container) =>
				container.name === sessionExecutorContainerNameV1 ||
				container.name === piCompanionName ||
				container.name === "claude-paseo" ||
				container.name === "opencode-paseo",
		)
	)
		return sdkOrExecutorPodSpecMatches(currentSpec, expectedSpec);
	const currentContainer = currentSpec?.containers?.[0];
	const expectedContainer = expectedSpec?.containers?.[0];
	if (!currentSpec || !expectedSpec || !currentContainer || !expectedContainer)
		return false;
	if (
		currentSpec.containers.length !== expectedSpec.containers.length ||
		(currentSpec.initContainers?.length ?? 0) !==
			(expectedSpec.initContainers?.length ?? 0) ||
		(currentSpec.ephemeralContainers?.length ?? 0) !==
			(expectedSpec.ephemeralContainers?.length ?? 0)
	)
		return false;
	if (
		!workspaceSnapshotPodSpecMatchesV1(currentSpec, {
			initContainers: expectedSpec.initContainers ?? [],
			volumes: [],
			containerMounts: new Map(),
			manifest: "",
		})
	)
		return false;
	const normalizeEnv = (env: typeof expectedContainer.env) =>
		(env ?? [])
			.map(({ name, value = "", valueFrom }) => ({ name, value, valueFrom }))
			.sort((left, right) => left.name.localeCompare(right.name));
	return (
		currentSpec.serviceAccountName === expectedSpec.serviceAccountName &&
		stableJson(currentSpec.imagePullSecrets ?? []) ===
			stableJson(expectedSpec.imagePullSecrets ?? []) &&
		currentSpec.automountServiceAccountToken ===
			expectedSpec.automountServiceAccountToken &&
		currentSpec.enableServiceLinks === expectedSpec.enableServiceLinks &&
		podSecurityContextMatches(
			currentSpec.securityContext,
			expectedSpec.securityContext,
		) &&
		currentSpec.restartPolicy === expectedSpec.restartPolicy &&
		currentSpec.hostNetwork === expectedSpec.hostNetwork &&
		currentSpec.hostPID === expectedSpec.hostPID &&
		currentSpec.hostIPC === expectedSpec.hostIPC &&
		currentContainer.name === expectedContainer.name &&
		currentContainer.image === expectedContainer.image &&
		immutableImagePullPolicyMatches(currentContainer, expectedContainer) &&
		stableJson(currentContainer.resources) ===
			stableJson(expectedContainer.resources) &&
		currentContainer.workingDir === expectedContainer.workingDir &&
		stableJson(
			(currentContainer.ports ?? []).map((port) => ({
				...port,
				protocol: port.protocol ?? "TCP",
			})),
		) ===
			stableJson(
				(expectedContainer.ports ?? []).map((port) => ({
					...port,
					protocol: port.protocol ?? "TCP",
				})),
			) &&
		stableJson(normalizeEnv(currentContainer.env)) ===
			stableJson(normalizeEnv(expectedContainer.env)) &&
		stableJson(currentContainer.volumeMounts ?? []) ===
			stableJson(expectedContainer.volumeMounts ?? []) &&
		stableJson(currentContainer.securityContext ?? {}) ===
			stableJson(expectedContainer.securityContext ?? {}) &&
		readinessProbeMatches(
			currentContainer.readinessProbe,
			expectedContainer.readinessProbe,
		) &&
		stableJson(currentSpec.volumes ?? []) ===
			stableJson(expectedSpec.volumes ?? [])
	);
}

/** New executor Pods compare every field of every container; no legacy layout tolerances. */
export function sdkOrExecutorPodSpecMatches(
	current: V1Pod["spec"],
	expected: NonNullable<V1Pod["spec"]>,
) {
	if (
		!current ||
		current.containers.length !== expected.containers.length ||
		(current.initContainers?.length ?? 0) !==
			(expected.initContainers?.length ?? 0) ||
		(current.ephemeralContainers?.length ?? 0) !== 0 ||
		current.shareProcessNamespace !== false ||
		current.hostPID === true ||
		current.hostIPC === true ||
		current.hostNetwork === true
	)
		return false;
	const normalizeMount = (
		mount: NonNullable<V1Container["volumeMounts"]>[number],
	) => ({
		...mount,
		readOnly: mount.readOnly ?? false,
		subPath: mount.subPath ?? "",
		subPathExpr: mount.subPathExpr ?? "",
		mountPropagation: mount.mountPropagation ?? "None",
		recursiveReadOnly: mount.recursiveReadOnly ?? "Disabled",
	});
	const normalizeContainer = (container: V1Container) => ({
		...container,
		command: container.command ?? [],
		args: container.args ?? [],
		env: (container.env ?? [])
			.map((entry) => ({
				...entry,
				value: entry.value ?? "",
				...(entry.valueFrom
					? {
							valueFrom: {
								...entry.valueFrom,
								...(entry.valueFrom.fieldRef
									? {
											fieldRef: {
												apiVersion: "v1",
												...entry.valueFrom.fieldRef,
											},
										}
									: {}),
								...(entry.valueFrom.secretKeyRef
									? {
											secretKeyRef: {
												optional: false,
												...entry.valueFrom.secretKeyRef,
											},
										}
									: {}),
							},
						}
					: {}),
			}))
			.sort((left, right) => left.name.localeCompare(right.name)),
		envFrom: container.envFrom ?? [],
		ports: (container.ports ?? []).map((port) => ({
			protocol: "TCP",
			...port,
		})),
		volumeMounts: (container.volumeMounts ?? []).map(normalizeMount),
		volumeDevices: container.volumeDevices ?? [],
		stdin: container.stdin ?? false,
		stdinOnce: container.stdinOnce ?? false,
		tty: container.tty ?? false,
		terminationMessagePath:
			container.terminationMessagePath ?? "/dev/termination-log",
		terminationMessagePolicy: container.terminationMessagePolicy ?? "File",
		readinessProbe: readinessProbeShape(container.readinessProbe),
	});
	const containersMatch = (
		actual: readonly V1Container[],
		desired: readonly V1Container[],
	) =>
		actual.every((container, index) => {
			const target = desired[index];
			if (!target || !immutableImagePullPolicyMatches(container, target))
				return false;
			const resources = target.resources;
			if (
				resources &&
				!matchesResources(container.resources, {
					requests: {
						...resources.requests,
						cpu: resources.requests?.cpu ?? "",
						memory: resources.requests?.memory ?? "",
					},
					limits: {
						...resources.limits,
						cpu: resources.limits?.cpu ?? "",
						memory: resources.limits?.memory ?? "",
					},
				})
			)
				return false;
			// A p1 checkpoint Pod created before the acceptance projection has
			// the same runtime authority. Once present, compare the projection exactly.
			const legacyAcceptanceProjection =
				target.name === sessionSandboxRuntimeContainerName &&
				target.env?.some(
					({ name }) => name === checkpointAcceptanceNamespaceEnvV1,
				) &&
				!container.env?.some(
					({ name }) => name === checkpointAcceptanceNamespaceEnvV1,
				);
			const compatibleTarget = legacyAcceptanceProjection
				? {
						...target,
						env: target.env?.filter(
							({ name }) => name !== checkpointAcceptanceNamespaceEnvV1,
						),
					}
				: target;
			return (
				stableJson(
					normalizeContainer({
						...container,
						imagePullPolicy: target.imagePullPolicy,
						...(resources ? { resources } : {}),
					}),
				) === stableJson(normalizeContainer(compatibleTarget))
			);
		});
	if (
		!containersMatch(current.containers, expected.containers) ||
		!containersMatch(
			current.initContainers ?? [],
			expected.initContainers ?? [],
		)
	)
		return false;
	const normalizePod = (spec: NonNullable<V1Pod["spec"]>) => ({
		...spec,
		containers: [],
		initContainers: [],
		ephemeralContainers: [],
		nodeName: undefined,
		imagePullSecrets: spec.imagePullSecrets ?? [],
		serviceAccount: spec.serviceAccount ?? spec.serviceAccountName,
		dnsPolicy: spec.dnsPolicy ?? "ClusterFirst",
		schedulerName: spec.schedulerName ?? "default-scheduler",
		terminationGracePeriodSeconds: spec.terminationGracePeriodSeconds ?? 30,
		priority: spec.priority ?? 0,
		preemptionPolicy: spec.preemptionPolicy ?? "PreemptLowerPriority",
		hostPID: spec.hostPID ?? false,
		hostIPC: spec.hostIPC ?? false,
		hostNetwork: spec.hostNetwork ?? false,
		tolerations: (spec.tolerations ?? []).filter(
			(entry) =>
				![
					{
						key: "node.kubernetes.io/memory-pressure",
						operator: "Exists",
						effect: "NoSchedule",
					},
					{
						key: "node.kubernetes.io/not-ready",
						operator: "Exists",
						effect: "NoExecute",
						tolerationSeconds: 300,
					},
					{
						key: "node.kubernetes.io/unreachable",
						operator: "Exists",
						effect: "NoExecute",
						tolerationSeconds: 300,
					},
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
				].some((allowed) => stableJson(entry) === stableJson(allowed)),
		),
		volumes: (spec.volumes ?? []).map((volume) => ({
			...volume,
			...(volume.persistentVolumeClaim
				? {
						persistentVolumeClaim: {
							readOnly: false,
							...volume.persistentVolumeClaim,
						},
					}
				: {}),
			...(volume.secret
				? { secret: { defaultMode: 420, optional: false, ...volume.secret } }
				: {}),
		})),
	});
	return (
		stableJson(normalizePod(current)) === stableJson(normalizePod(expected))
	);
}

function readinessProbeShape(probe: V1Container["readinessProbe"]) {
	return probe
		? {
				...probe,
				httpGet: probe.httpGet
					? {
							...probe.httpGet,
							scheme: probe.httpGet.scheme ?? "HTTP",
						}
					: undefined,
				initialDelaySeconds: probe.initialDelaySeconds ?? 0,
				timeoutSeconds: probe.timeoutSeconds ?? 1,
				periodSeconds: probe.periodSeconds ?? 10,
				successThreshold: probe.successThreshold ?? 1,
				failureThreshold: probe.failureThreshold ?? 3,
			}
		: undefined;
}

/**
 * The probe period changed from five to one second for newly-created Pods.
 * Keep the previous exact shape valid during rollout so an already-owned Pod
 * is not misclassified as drift or conflict merely because kubelet has not
 * rebuilt it. All other probe fields remain exact and fail closed.
 */
function readinessProbeMatches(
	current: V1Container["readinessProbe"],
	expected: V1Container["readinessProbe"],
) {
	const actualShape = readinessProbeShape(current);
	const expectedShape = readinessProbeShape(expected);
	if (stableJson(actualShape) === stableJson(expectedShape)) return true;
	if (expectedShape?.periodSeconds !== 1 || actualShape?.periodSeconds !== 5)
		return false;
	return (
		stableJson({ ...actualShape, periodSeconds: 1 }) ===
		stableJson(expectedShape)
	);
}

function resourceSpecMatches(
	current: KubernetesObject,
	expected: KubernetesObject,
) {
	switch (expected.kind) {
		case "Pod":
			return podSpecMatches(current, expected as V1Pod);
		case "PersistentVolumeClaim":
			return pvcSpecMatches(current, expected as V1PersistentVolumeClaim);
		case "ServiceAccount":
			return (
				(current as V1ServiceAccount).automountServiceAccountToken === false
			);
		case "Secret": {
			// Immutable: any data drift is a replaced object, never an update.
			const actual = current as V1Secret;
			const wanted = expected as V1Secret;
			return (
				actual.type === wanted.type &&
				actual.immutable === true &&
				actual.stringData === undefined &&
				stableJson(actual.data ?? {}) === stableJson(wanted.data ?? {})
			);
		}
		case "NetworkPolicy": {
			if (
				current.metadata?.annotations?.[nativeEgressPolicyAnnotationV1] !==
				expected.metadata?.annotations?.[nativeEgressPolicyAnnotationV1]
			)
				return false;
			const actual = (current as V1NetworkPolicy).spec;
			const wanted = (expected as V1NetworkPolicy).spec;
			const matchLabels = legacyComparableLabels(
				actual?.podSelector?.matchLabels,
				wanted?.podSelector?.matchLabels,
			);
			return (
				stableJson(normalizeNetworkPolicySpec(actual)) ===
				stableJson(
					normalizeNetworkPolicySpec(
						wanted && matchLabels !== wanted.podSelector?.matchLabels
							? {
									...wanted,
									podSelector: { ...wanted.podSelector, matchLabels },
								}
							: wanted,
					),
				)
			);
		}
		case "Service": {
			const actual = (current as V1Service).spec;
			const wanted = (expected as V1Service).spec;
			const ports = (spec: V1Service["spec"]) =>
				spec?.ports?.map((port) => ({
					name: port.name,
					port: port.port,
					targetPort: port.targetPort,
					protocol: port.protocol ?? "TCP",
				}));
			return (
				actual?.type === wanted?.type &&
				stableJson(actual?.selector) ===
					stableJson(
						legacyComparableLabels(actual?.selector, wanted?.selector),
					) &&
				stableJson(ports(actual)) === stableJson(ports(wanted)) &&
				!actual?.externalIPs?.length &&
				!actual?.externalName
			);
		}
		default:
			return false;
	}
}

/**
 * #4199 C2 (Spec §13.5.6 工具声明): whether a Session Host declares the dynamic Connection
 * tools is decided once, when the Worker creates its Pod (Pod env cannot change afterwards).
 * When the live Host differs from the current decision, the expected render takes the live
 * state only if the Pod carries the Worker's proof of exactly that state (contract digest or
 * none) for this namespace, Sandbox, generation and fence, and a live contract also passes
 * the Worker's contract check. A later association change or contract withdrawal then keeps
 * the original declaration without conflict or drift. A Pod cannot prove a contract or a
 * removal on its own: without the proof, or without the key, it stays a mismatch.
 */
function withLivePublicationContract(
	current: KubernetesObject,
	expected: KubernetesObject,
	allocation: SessionSandboxAllocationV1,
	proofKey: string | undefined,
): KubernetesObject {
	const bootstrap = allocation.connectionInstallBootstrap;
	if (expected.kind !== "Pod" || current.kind !== "Pod" || !bootstrap)
		return expected;
	const name = (expected as V1Pod).spec?.containers[0]?.name;
	const host = (current as V1Pod).spec?.containers.find((c) => c.name === name);
	const entries =
		host?.env?.filter(
			(e) => e.name === connectionInstallPublicationContractEnvironmentV1,
		) ?? [];
	const live = entries[0];
	if (!host || entries.length > 1 || live?.valueFrom !== undefined)
		return expected;
	const contract = live?.value;
	if (contract === bootstrap.publicationContract) return expected;
	if (
		proofKey === undefined ||
		(contract !== undefined &&
			parseConnectionManualPublicationContractV1(
				contract,
				connectionManualPublicationDescriptorV1,
			).status !== "valid")
	)
		return expected;
	const proof =
		current.metadata?.annotations?.[
			connectionManualPublicationProofAnnotationV1
		];
	if (
		!connectionManualPublicationProofMatchesV1(proof, proofKey, {
			namespace: allocation.namespace,
			sandboxId: allocation.sandboxId,
			generation: allocation.generation,
			resourceFence: allocation.resourceFence,
			...(contract === undefined ? {} : { contract }),
		})
	)
		return expected;
	const {
		publicationContract: _contract,
		publicationProof: _proof,
		...rest
	} = bootstrap;
	const aligned = sessionSandboxResourcesV1({
		...allocation,
		connectionInstallBootstrap: {
			...rest,
			publicationProof: proof as string,
			...(contract === undefined ? {} : { publicationContract: contract }),
		},
	}).find((resource) => resource.kind === "Pod");
	if (!aligned) throw new WorkloadKubernetesError("policy");
	return aligned;
}

function withoutOAuthProvisioning<T extends KubernetesObject>(
	object: T,
	allocation: SessionSandboxResourceInputV1,
): T {
	const copy = structuredClone(object);
	if (copy.kind === "Pod") {
		const spec = (copy as V1Pod).spec;
		if (spec) {
			spec.initContainers = spec.initContainers?.filter(
				(c) => c.name !== "runtime-oauth-provision",
			);
			spec.volumes = spec.volumes?.filter(
				(v) => !v.name.startsWith("runtime-oauth-"),
			);
			for (const c of spec.containers) {
				c.volumeMounts = c.volumeMounts?.filter(
					(v) => !v.name.startsWith("runtime-oauth-"),
				);
				c.ports = c.ports?.filter((p) => p.name !== "oauth");
				c.env = c.env?.filter(
					(e) =>
						!e.name.startsWith("AGENT_INFRA_RUNTIME_CONNECTION_INSTALL_") &&
						![
							"AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_FILE",
							"AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_PROVISIONED",
							"AGENT_INFRA_RUNTIME_CONNECTION_OAUTH_BINDING_READ",
							"AGENT_INFRA_RUNTIME_PRINCIPAL",
							"AGENT_INFRA_RUNTIME_SANDBOX_ID",
							"AGENT_INFRA_RUNTIME_SESSION_ID",
							"AGENT_INFRA_RUNTIME_SESSION_GENERATION",
							...(allocation.runtime?.sessionExecutor
								? []
								: ["AGENT_INFRA_RUNTIME_POD_UID"]),
						].includes(e.name),
				);
			}
		}
	} else if (copy.kind === "Secret") {
		const data = (copy as V1Secret).data;
		if (data) delete data[connectionInstallReadbackSecretKeyV1];
	} else if (copy.kind === "Service") {
		const spec = (copy as V1Service).spec;
		if (spec) spec.ports = spec.ports?.filter((p) => p.name !== "oauth");
	} else if (copy.kind === "NetworkPolicy") {
		const spec = (copy as V1NetworkPolicy).spec;
		if (spec) {
			spec.ingress = spec.ingress?.filter((rule) =>
				rule.ports?.some((p) => p.port === allocation.containerPort),
			);
			const bootstrap = allocation.connectionInstallBootstrap;
			if (bootstrap) {
				const workerPort = Number(new URL(bootstrap.workerOrigin).port);
				const readback = stableJson({
					to: [
						{
							podSelector: {
								matchLabels: allocation.authorizedIngressSelector,
							},
						},
					],
					ports: [{ protocol: "TCP", port: workerPort }],
				});
				const index =
					spec.egress?.findLastIndex((rule) => stableJson(rule) === readback) ??
					-1;
				if (index !== -1) spec.egress?.splice(index, 1);
			}
		}
	}
	return copy;
}

function normalizeNetworkPolicySpec(spec: V1NetworkPolicy["spec"]) {
	return {
		...spec,
		egress: (spec?.egress ?? []).map((rule) => ({
			...rule,
			ports: rule.ports?.map((port) => ({ protocol: "TCP", ...port })),
		})),
		ingress: spec?.ingress?.map((rule) => ({
			...rule,
			_from:
				rule._from ?? (rule as typeof rule & { from?: typeof rule._from }).from,
			from: undefined,
		})),
	};
}

function owned(
	current: KubernetesObject,
	expected: KubernetesObject,
	allocation: SessionSandboxLabelIdentityV1 & {
		readonly resourceFence: number;
	},
	controllerResource?: SessionSandboxResourceIdentityV1,
) {
	const currentLabels = current.metadata?.labels ?? {};
	const expectedLabels = expected.metadata?.labels ?? {};
	const currentFence =
		current.metadata?.annotations?.["agent-infra.agora.io/fence"];
	const managed =
		current.metadata?.annotations?.["agent-infra.agora.io/managed"];
	const controllers =
		current.metadata?.ownerReferences?.filter((owner) => owner.controller) ??
		[];
	const [controller] = controllers;
	const controllerMatches = controllerResource
		? controllers.length === 1 &&
			controller?.apiVersion ===
				(controllerResource.kind === "Sandbox"
					? "agents.x-k8s.io/v1beta1"
					: "v1") &&
			controller.kind === controllerResource.kind &&
			controller.name === controllerResource.name &&
			controller.uid === controllerResource.uid &&
			controllerResource.namespace === current.metadata?.namespace
		: controllers.length === 0;
	return (
		controllerMatches &&
		managed === "session-sandbox-v1" &&
		sessionSandboxLabelsMatchV1(currentLabels, expectedLabels) &&
		hasSessionSandboxIdentityV1(current, allocation) &&
		currentFence === String(allocation.resourceFence)
	);
}

/** A Core replacement must still belong to the recorded Sandbox and allocation fence. */
export function isOwnedCoreSessionPodV1(
	pod: KubernetesObject,
	allocation: SessionSandboxLabelIdentityV1 &
		Pick<SessionSandboxAllocationV1, "namespace" | "podName" | "resourceFence">,
	sandbox: SessionSandboxResourceIdentityV1,
) {
	return (
		sandbox.kind === "Sandbox" &&
		!!sandbox.uid &&
		sandbox.name === allocation.podName &&
		sandbox.namespace === allocation.namespace &&
		pod.metadata?.name === allocation.podName &&
		!!pod.metadata.uid &&
		owned(
			pod,
			{ metadata: metadata(allocation, allocation.podName) },
			allocation,
			sandbox,
		)
	);
}

/**
 * 与 owned() 相同，但 fence 注解与 generation 标签只要求不高于 allocation 的值。只用于已被
 * 来源记录钉住 UID 的保留 PVC：沙箱停止后 PVC 不会被改写，它的 fence 与 generation 停在
 * 最初准备时的值；更高的值说明有更新的写入方，仍失败关闭（#2917）。
 */
function ownedAtOrBefore(
	current: KubernetesObject,
	allocation: SessionSandboxAllocationV1,
) {
	if (current.kind !== "PersistentVolumeClaim") return false;
	const counter = (value: string | undefined) => {
		const parsed = Number(value);
		return value !== undefined &&
			String(parsed) === value &&
			Number.isSafeInteger(parsed) &&
			parsed >= 1
			? parsed
			: undefined;
	};
	const resourceFence = counter(
		current.metadata?.annotations?.["agent-infra.agora.io/fence"],
	);
	const generation = counter(
		current.metadata?.labels?.["agent-infra.agora.io/generation"],
	);
	if (
		resourceFence === undefined ||
		generation === undefined ||
		resourceFence > allocation.resourceFence ||
		generation > allocation.generation
	)
		return false;
	const earlier = { ...allocation, generation, resourceFence };
	return owned(
		current,
		{ metadata: metadata(earlier, earlier.pvcName) },
		earlier,
	);
}

export class SessionExecutorStartupExpiredV1 extends WorkloadKubernetesError {
	constructor() {
		super("policy");
	}
}

/** Observe the Owner references on the original immutable Pod without opening its Secret. */
function requireArchiveOwnerEnvironmentNames(
	allocation: SessionSandboxAllocationV1,
	pod: V1Pod | null,
	previous: readonly SessionSandboxResourceIdentityV1[],
	expected: readonly string[] | undefined,
) {
	const prior = previous.filter((resource) => resource.kind === "Pod");
	if (
		prior.length !== 1 ||
		prior[0]?.namespace !== allocation.namespace ||
		prior[0].name !== allocation.podName ||
		!prior[0].uid ||
		!pod?.metadata?.resourceVersion ||
		pod.metadata.uid !== prior[0].uid ||
		pod.metadata.namespace !== allocation.namespace ||
		pod.metadata.name !== allocation.podName ||
		pod.metadata.deletionTimestamp ||
		!hasSessionSandboxIdentityV1(pod, allocation)
	)
		throw new WorkloadKubernetesError("conflict");
	const names =
		pod.spec?.containers
			.find((entry) => entry.name === sessionSandboxRuntimeContainerName)
			?.env?.flatMap((entry) => {
				const ref = entry.valueFrom?.secretKeyRef;
				return /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.name) &&
					!entry.name.startsWith("AGENT_INFRA_") &&
					ref?.name === allocation.secretName &&
					ref.key === entry.name &&
					ref.optional === false
					? [entry.name]
					: [];
			}) ?? [];
	if (
		!expected ||
		expected.length !== allocation.runtime?.custom?.secretRefs.length ||
		!isDeepStrictEqual(names.toSorted(), expected)
	)
		throw new WorkloadKubernetesError("conflict");
	return expected;
}

export function createSessionSandboxWorkloadAdapterV1(options: {
	readonly fetch?: typeof fetch;
	readonly client: WorkerKubernetesClientV1;
	readonly executorIdentityIssuer?: KeyObject;
	/** #4199 C2: deployment service token keying the declaration proof; absent compares strictly. */
	readonly connectionPublicationProofKey?: string;
}) {
	const coreApiVersion = "agents.x-k8s.io/v1beta1";
	const pvcUidAnnotation = "agent-infra.agora.io/core-pvc-uid";
	const sessionEgressGate = "agent-infra.agora.io/session-egress";
	type CoreSandbox = KubernetesObject & {
		spec: {
			service: boolean;
			operatingMode: "Running" | "Suspended";
			volumeClaimTemplates?: unknown[];
			podTemplate: Pick<V1Pod, "metadata" | "spec">;
		};
	};
	async function assertEgressIsolation(
		allocation: SessionSandboxAllocationV1,
		resources: SessionSandboxResourceSetV1,
		currentPod?: KubernetesObject | null,
	) {
		if (
			allocation.desiredState !== "running" ||
			(!allocation.egress.nativeEgress &&
				!allocation.checkpoint &&
				!allocation.workspaceSnapshotProjection)
		)
			return;
		let policies = await options.client.list<V1NetworkPolicy>(
			"NetworkPolicy",
			"",
		);
		if (allocation.egress.nativeEgress?.mode === "public-web") {
			// A Session uses agent-ref. An Agent's own NetworkPolicy requires ownerLabel.
			// Verify the rendered Pod and read back admission/label changes before routing.
			const selector =
				sandboxNetworkPolicy(resources).spec?.podSelector?.matchLabels;
			const selected = (candidate: KubernetesObject) => {
				const labels = candidate.metadata?.labels;
				return (
					labels &&
					selector &&
					Object.keys(selector).length > 0 &&
					!Object.hasOwn(labels, ownerLabel) &&
					Object.entries(selector).every(
						([key, value]) => labels[key] === value,
					)
				);
			};
			const pod =
				currentPod === undefined
					? await options.client.read("Pod", allocation.podName)
					: currentPod;
			if (!selected(sandboxPod(resources)) || (pod && !selected(pod)))
				throw new WorkloadKubernetesError("policy");
			const currentSessionPolicy = await options.client.read(
				"NetworkPolicy",
				allocation.networkPolicyName,
			);
			if (currentSessionPolicy?.metadata?.deletionTimestamp)
				throw new WorkloadKubernetesError("policy");
			policies = policies.filter((policy) => {
				const selector = policy.spec?.podSelector;
				return (
					!Object.hasOwn(selector?.matchLabels ?? {}, ownerLabel) &&
					!selector?.matchExpressions?.some(
						(e) =>
							e.key === ownerLabel &&
							(e.operator === "Exists" || e.operator === "In"),
					)
				);
			});
		}
		if (hasAdditionalEgressPolicyV1(policies, sandboxNetworkPolicy(resources)))
			throw new WorkloadKubernetesError("policy");
	}
	async function releaseSessionEgressGate(
		allocation: SessionSandboxAllocationV1,
		resources: SessionSandboxResourceSetV1,
		pod: V1Pod,
	) {
		const spec = pod.spec;
		if (
			!spec ||
			spec.nodeName ||
			spec.schedulingGates?.length !== 1 ||
			spec.schedulingGates[0]?.name !== sessionEgressGate
		)
			throw new WorkloadKubernetesError("policy");
		const released = { ...pod, spec: { ...spec } };
		delete released.spec.schedulingGates;
		const expected = sandboxPod(resources);
		if (
			!owned(pod, expected, allocation) ||
			!podSpecMatches(
				released,
				withLivePublicationContract(
					pod,
					expected,
					allocation,
					options.connectionPublicationProofKey,
				) as V1Pod,
			)
		)
			throw new WorkloadKubernetesError("conflict");
		const policy = await options.client.read(
			"NetworkPolicy",
			allocation.networkPolicyName,
		);
		if (
			!policy ||
			policy.metadata?.deletionTimestamp ||
			!owned(policy, sandboxNetworkPolicy(resources), allocation) ||
			!resourceSpecMatches(policy, sandboxNetworkPolicy(resources))
		)
			throw new WorkloadKubernetesError("conflict");
		await assertEgressIsolation(allocation, resources, pod);
		// Kubernetes checks the admitted Pod's resourceVersion on this update.
		await options.client.replace(released);
	}
	const coreBinding = async (
		allocation: SessionSandboxAllocationV1,
		pod: V1Pod,
		previous: readonly SessionSandboxResourceIdentityV1[],
		create: boolean,
	) => {
		const pvc = await options.client.read(
			"PersistentVolumeClaim",
			allocation.pvcName,
		);
		const pvcUid = pvc?.metadata?.uid;
		if (
			!pvc ||
			!pvcUid ||
			pvc.metadata?.deletionTimestamp ||
			!owned(
				pvc,
				{ metadata: metadata(allocation, allocation.pvcName) },
				allocation,
			)
		)
			throw new WorkloadKubernetesError("conflict");
		const expected: CoreSandbox = {
			apiVersion: coreApiVersion,
			kind: "Sandbox",
			metadata: {
				...metadata(allocation, allocation.podName),
				annotations: {
					...metadata(allocation, allocation.podName).annotations,
					[pvcUidAnnotation]: pvcUid,
				},
			},
			spec: {
				service: false,
				operatingMode: "Running",
				podTemplate: {
					metadata: {
						labels: pod.metadata?.labels,
						annotations: pod.metadata?.annotations,
					},
					spec: pod.spec,
				},
			},
		};
		const prior = previous.find((resource) => resource.kind === "Sandbox");
		let current = await options.client.read<CoreSandbox>(
			"Sandbox",
			allocation.podName,
		);
		if (!current && create && !prior) {
			if (await options.client.read("Pod", allocation.podName))
				throw new WorkloadKubernetesError("conflict");
			await options.client.create(expected);
			current = await options.client.read<CoreSandbox>(
				"Sandbox",
				allocation.podName,
			);
		}
		const uid = current?.metadata?.uid;
		const resourceVersion = current?.metadata?.resourceVersion;
		if (
			!current ||
			!uid ||
			!resourceVersion ||
			current.metadata?.deletionTimestamp ||
			current.metadata?.name !== allocation.podName ||
			current.metadata.namespace !== allocation.namespace ||
			current.apiVersion !== coreApiVersion ||
			current.kind !== "Sandbox" ||
			!owned(current, expected, allocation) ||
			(prior && prior.uid !== uid) ||
			(prior?.sdkTextOnly !== undefined &&
				prior.sdkTextOnly !== (allocation.runtime?.textOnly === true)) ||
			current.metadata.annotations?.[pvcUidAnnotation] !== pvcUid ||
			current.spec.service !== false ||
			current.spec.operatingMode !== "Running" ||
			current.spec.volumeClaimTemplates?.length ||
			stableJson(current.spec.podTemplate) !==
				stableJson({
					...expected.spec.podTemplate,
					spec: compatibleArchiveReadinessPodSpec(
						current.spec.podTemplate.spec,
						expected.spec.podTemplate.spec,
					),
				})
		)
			throw new WorkloadKubernetesError("conflict");
		return {
			kind: "Sandbox" as const,
			...(allocation.runtime?.driver === "codex" &&
			allocation.runtime.transport === "paseo-sdk-pod"
				? { sdkTextOnly: allocation.runtime.textOnly === true }
				: {}),
			namespace: allocation.namespace,
			name: allocation.podName,
			uid,
			resourceVersion,
		};
	};
	const ensureExecutorIdentity = async (
		pod: KubernetesObject,
		allocation: SessionSandboxAllocationV1,
	) => {
		const binding = allocation.runtime?.sessionExecutor?.binding;
		const issuer = options.executorIdentityIssuer;
		const expiresAt = allocation.executorStartupDeadline;
		if (!binding || !issuer || !expiresAt || !options.client.readMetadata)
			throw new WorkloadKubernetesError("policy");
		const current = await options.client.read<V1Pod>("Pod", allocation.podName);
		const podUid = current?.metadata?.uid;
		if (
			!current ||
			!podUid ||
			!owned(current, pod, allocation) ||
			current.metadata?.annotations?.[executorStartupDeadlineAnnotationV1] !==
				String(expiresAt)
		)
			throw new WorkloadKubernetesError("conflict");
		const name = executorStartupRefV1(binding);
		const published = await options.client.readMetadata("Secret", name);
		if (
			published &&
			(published.metadata?.name !== name ||
				published.metadata?.namespace !== allocation.namespace ||
				!published.metadata.uid ||
				!published.metadata.resourceVersion ||
				published.metadata.deletionTimestamp !== undefined ||
				published.metadata.ownerReferences?.length !== 1 ||
				!published.metadata.ownerReferences.some(
					(owner) =>
						owner.apiVersion === "v1" &&
						owner.kind === "Pod" &&
						owner.name === allocation.podName &&
						owner.uid === podUid,
				))
		)
			throw new WorkloadKubernetesError("conflict");
		const initialized = current.status?.initContainerStatuses?.some(
			(container) =>
				container.name === "codex-session-workspace-init" &&
				container.state?.terminated?.exitCode === 0,
		);
		const expired = Date.now() >= expiresAt;
		if (
			expired &&
			(!initialized ||
				!current.status?.conditions?.some(
					(condition) =>
						condition.type === "Ready" && condition.status === "True",
				))
		)
			throw new SessionExecutorStartupExpiredV1();
		if (initialized) {
			if (published?.metadata?.uid && published.metadata.resourceVersion)
				await options.client.delete({
					apiVersion: "v1",
					kind: "Secret",
					metadata: published.metadata,
				});
			return;
		}
		if (published) return;
		const identities = issueExecutorStartIdentityV1(
			{
				podUid,
				bindingDigest: codexSessionExecutorBindingDigestV1(binding),
				startupRef: name,
				expiresAt,
			},
			issuer,
		);
		await options.client.create<V1Secret>({
			apiVersion: "v1",
			kind: "Secret",
			type: "Opaque",
			immutable: true,
			metadata: {
				...metadata(allocation, name),
				ownerReferences: [
					{
						apiVersion: "v1",
						kind: "Pod",
						name: allocation.podName,
						uid: podUid,
					},
				],
			},
			data: {
				host: Buffer.from(JSON.stringify(identities.host)).toString("base64"),
				runner: Buffer.from(JSON.stringify(identities.runner)).toString(
					"base64",
				),
			},
		});
	};
	const validateSkillSource = async (
		allocation: SessionSandboxAllocationV1,
	) => {
		if (!allocation.skillHub || allocation.desiredState !== "running") return;
		if (allocation.skillDeliveryImage) {
			if (!(await readSkillHubDeliveryV1(options.client, allocation.skillHub)))
				throw new WorkloadKubernetesError("unavailable");
			return;
		}
		const owner = workloadResourceNameV1(allocation.agentId);
		const name = `${owner}-data`;
		const source = await options.client.read("PersistentVolumeClaim", name);
		if (
			!source?.metadata?.uid ||
			!source.metadata.resourceVersion ||
			source.metadata.name !== name ||
			source.metadata.namespace !== allocation.namespace ||
			source.metadata.deletionTimestamp ||
			source.metadata.labels?.[ownerLabel] !== owner ||
			source.metadata.annotations?.[agentAnnotation] !== allocation.agentId
		)
			throw new WorkloadKubernetesError("conflict");
	};
	return {
		/**
		 * #2917：来源本身已停止（只记录了保留的 PVC）时，不删除任何资源，只读证明停止：
		 * 其余资源按名称都不存在（任何同名对象都失败关闭，不删除也不接管），PVC 是来源
		 * 记录的同一个（UID、身份一致，fence 不高于来源 fence）。
		 */
		async confirmStoppedSource(
			allocation: SessionSandboxAllocationV1,
			previous: readonly SessionSandboxResourceIdentityV1[],
			context: {
				readonly sourceGeneration: number;
				readonly sourceResourceFence: number;
				readonly targetGeneration: number;
				readonly targetResourceFence: number;
			},
		): Promise<SessionSandboxStopReceiptV1> {
			if (options.client.namespace !== allocation.namespace)
				throw new WorkloadKubernetesError("policy");
			validateAllocation(allocation);
			const [prior] = previous;
			if (
				allocation.checkpoint
					? previous.length !== 0
					: previous.length !== 1 ||
						prior?.kind !== "PersistentVolumeClaim" ||
						prior.namespace !== allocation.namespace ||
						prior.name !== allocation.pvcName
			)
				throw new WorkloadKubernetesError("conflict");
			const expectedResources = sessionSandboxResourcesV1({
				...allocation,
				desiredState: "stopped",
			});
			if (
				allocation.podController &&
				(await options.client.read("Sandbox", allocation.podName))
			)
				throw new WorkloadKubernetesError("conflict");
			for (const expected of expectedResources) {
				if (expected.kind === "PersistentVolumeClaim") continue;
				const kind = expected.kind as SessionSandboxResourceIdentityV1["kind"];
				if (await options.client.read(kind, expected.metadata?.name ?? ""))
					throw new WorkloadKubernetesError("conflict");
			}
			const pvc = await options.client.read(
				"PersistentVolumeClaim",
				allocation.pvcName,
			);
			const receipt = {
				schemaVersion: 1 as const,
				sandboxId: allocation.sandboxId,
				sessionId: allocation.sessionId,
				...context,
				removed: [],
			};
			if (allocation.checkpoint) {
				if (pvc) throw new WorkloadKubernetesError("conflict");
				return { ...receipt, retainedPVC: null };
			}
			if (
				!prior ||
				!pvc?.metadata?.resourceVersion ||
				pvc.metadata.uid !== prior.uid ||
				pvc.metadata.deletionTimestamp ||
				!ownedAtOrBefore(pvc, allocation)
			)
				throw new WorkloadKubernetesError("conflict");
			return {
				...receipt,
				retainedPVC: {
					...prior,
					resourceVersion: pvc.metadata.resourceVersion,
				},
			};
		},
		async prepareRetainedPVC(
			allocation: SessionSandboxAllocationV1,
			lifecycle: SessionSandboxLifecycleV1,
			previous: readonly SessionSandboxResourceIdentityV1[],
		) {
			validateAllocation(allocation);
			const { source, stopReceipt: receipt, preparation } = lifecycle;
			const prior = previous.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			);
			if (
				options.client.namespace !== allocation.namespace ||
				allocation.desiredState !== "running" ||
				lifecycle.authority.targetDesiredState !== "running" ||
				!receipt ||
				!receipt.retainedPVC ||
				!preparation ||
				preparation.generation !== allocation.generation ||
				preparation.resourceFence !== allocation.resourceFence ||
				source.sandbox.sandboxId !== allocation.sandboxId ||
				source.sandbox.sessionId !== allocation.sessionId ||
				source.sandbox.agentId !== allocation.agentId ||
				source.sandbox.channelId !== allocation.channelId ||
				source.sandbox.principal.kind !== allocation.principal.kind ||
				source.sandbox.principal.id !== allocation.principal.id ||
				source.sandbox.resourceName !== allocation.resourceName ||
				source.sandbox.workspaceScope !== allocation.workspaceScope ||
				source.sandbox.generation > allocation.generation ||
				source.resourceFence >= allocation.resourceFence ||
				receipt.targetGeneration > allocation.generation ||
				receipt.targetResourceFence > allocation.resourceFence ||
				!decideSessionSandboxDrainObservationV1({
					sandbox: { ...source.sandbox, generation: receipt.targetGeneration },
					resourceFence: receipt.targetResourceFence,
					lifecycle,
					observation: {
						status: "stopped",
						resources: [receipt.retainedPVC],
						sourceStop: receipt,
					},
				}).finished ||
				!prior ||
				prior.uid !== receipt.retainedPVC.uid ||
				prior.namespace !== allocation.namespace ||
				prior.name !== allocation.pvcName ||
				prior.namespace !== receipt.retainedPVC.namespace ||
				prior.name !== receipt.retainedPVC.name
			)
				throw new WorkloadKubernetesError("conflict");
			const resources = sessionSandboxResourcesV1(allocation);
			const expected = resources.length === 6 && resources[1];
			if (!expected) throw new WorkloadKubernetesError("policy");
			const current = await options.client.read<V1PersistentVolumeClaim>(
				"PersistentVolumeClaim",
				allocation.pvcName,
			);
			if (
				!current ||
				current.metadata?.uid !== prior.uid ||
				!current.metadata.resourceVersion ||
				current.metadata.deletionTimestamp ||
				current.metadata.name !== prior.name ||
				current.metadata.namespace !== prior.namespace ||
				!pvcSpecMatches(current, expected)
			)
				throw new WorkloadKubernetesError("conflict");
			if (owned(current, expected, allocation)) return;
			const sourceAllocation = {
				...allocation,
				generation: source.sandbox.generation,
				resourceFence: source.resourceFence,
			};
			// 来源 PVC 的身份校验不依赖已销毁的 Session Secret 物化（#3305）。
			const sourceExpected = {
				...expected,
				metadata: metadata(sourceAllocation, sourceAllocation.pvcName),
			};
			// 来源已停止（#2917）时 PVC 的 fence 与 generation 停在最初准备时的值，UID 已被回执钉住。
			if (
				!(source.observation?.status === "stopped"
					? ownedAtOrBefore(current, sourceAllocation)
					: owned(current, sourceExpected, sourceAllocation))
			)
				throw new WorkloadKubernetesError("conflict");
			// Preserve the volume and use the observed UID/resourceVersion for this
			// single Store-authorized ownership transition, never an unfenced adoption.
			await options.client.replace({
				...current,
				metadata: {
					...current.metadata,
					labels: { ...current.metadata.labels, ...expected.metadata?.labels },
					annotations: {
						...current.metadata.annotations,
						...expected.metadata?.annotations,
					},
				},
			});
			const rebound = await options.client.read(
				"PersistentVolumeClaim",
				allocation.pvcName,
			);
			if (
				!rebound ||
				rebound.metadata?.uid !== prior.uid ||
				!rebound.metadata.resourceVersion ||
				!owned(rebound, expected, allocation) ||
				!pvcSpecMatches(rebound, expected)
			)
				throw new WorkloadKubernetesError("conflict");
		},
		async apply(
			allocation: SessionSandboxAllocationV1,
			previous: readonly SessionSandboxResourceIdentityV1[] = [],
			executorInstanceControl?: ExecutorInstanceControlV2,
		) {
			if (options.client.namespace !== allocation.namespace)
				throw new WorkloadKubernetesError("policy");
			assertSessionSandboxRuntimeForCreateV1(allocation);
			if (
				allocation.podController &&
				(allocation.namespace !== "ack-community-m1-4405" ||
					allocation.desiredState !== "running" ||
					allocation.runtime?.driver !== "codex" ||
					allocation.runtime.transport !== "paseo-sdk-pod" ||
					allocation.runtime.custom ||
					allocation.runtime.codexContainerBoundaryEnabled ||
					allocation.codexSessionExecutor ||
					allocation.runtime.sessionExecutor ||
					allocation.workspaceSnapshotProjection)
			)
				throw new WorkloadKubernetesError("policy");
			const resources = sessionSandboxResourcesV1(allocation);
			if (allocation.podController) {
				const current = await options.client.read(
					"Sandbox",
					allocation.podName,
				);
				if (current || previous.some((r) => r.kind === "Sandbox")) {
					await coreBinding(allocation, sandboxPod(resources), previous, false);
				} else if (await options.client.read("Pod", allocation.podName)) {
					throw new WorkloadKubernetesError("conflict");
				}
			}
			await validateSkillSource(allocation);
			await assertEgressIsolation(allocation, resources);
			// Check the complete previous set before any write. A vanished or replaced
			// instance needs Store-authorized recovery, not implicit allocation here.
			for (const prior of previous) {
				if (
					allocation.podController &&
					(prior.kind === "Sandbox" || prior.kind === "Pod")
				)
					continue;
				const expected = resources.find(
					(resource) => resource.kind === prior.kind,
				);
				if (
					!expected ||
					prior.namespace !== allocation.namespace ||
					prior.name !== expected.metadata?.name
				)
					throw new WorkloadKubernetesError("conflict");
				const current = await options.client.read(prior.kind, prior.name);
				if (
					!current ||
					current.metadata?.uid !== prior.uid ||
					!owned(current, expected, allocation)
				)
					throw new WorkloadKubernetesError("conflict");
			}
			const ensure = async (expected: KubernetesObject) => {
				if (
					allocation.desiredState === "stopped" &&
					stoppedAbsentKinds.has(expected.kind ?? "")
				) {
					const kind =
						expected.kind as SessionSandboxResourceIdentityV1["kind"];
					const current = await options.client.read(
						kind,
						expected.metadata?.name ?? "",
					);
					if (current) {
						if (!owned(current, expected, allocation))
							throw new WorkloadKubernetesError("conflict");
						await options.client.delete(current);
						if (await options.client.read(kind, expected.metadata?.name ?? ""))
							throw new WorkloadKubernetesError("unavailable");
					}
					return;
				}
				const kind = expected.kind as SessionSandboxResourceIdentityV1["kind"];
				const current = await options.client.read(
					kind,
					expected.metadata?.name ?? "",
				);
				// observation deliberately validates every owned resource before readiness.
				if (current && !owned(current, expected, allocation))
					throw new WorkloadKubernetesError("conflict");
				if (
					kind === "Pod" &&
					allocation.egress.nativeEgress?.mode === "public-web"
				) {
					const pod = sandboxPod(resources);
					if (!pod.spec) throw new WorkloadKubernetesError("policy");
					if (!current) {
						const admitted = await options.client.create<V1Pod>({
							...pod,
							spec: {
								...pod.spec,
								schedulingGates: [{ name: sessionEgressGate }],
							},
						});
						await releaseSessionEgressGate(allocation, resources, admitted);
						return;
					}
					if (
						(current as V1Pod).spec?.schedulingGates?.some(
							(gate) => gate.name === sessionEgressGate,
						)
					) {
						await releaseSessionEgressGate(
							allocation,
							resources,
							current as V1Pod,
						);
						return;
					}
				}
				if (!current) {
					if (expected.kind === "Pod" && allocation.executorInstance) {
						if (!executorInstanceControl)
							throw new WorkloadKubernetesError("policy");
						await executorInstanceControl.beforePodCreate();
					}
					await options.client.create(expected);
				} else if (expected.kind === "PersistentVolumeClaim") {
					if (
						!pvcSpecMatches(
							current as V1PersistentVolumeClaim,
							expected as V1PersistentVolumeClaim,
						)
					)
						throw new WorkloadKubernetesError("conflict");
				} else if (expected.kind === "Pod") {
					if (
						!podSpecMatches(
							current,
							withLivePublicationContract(
								current,
								expected,
								allocation,
								options.connectionPublicationProofKey,
							) as V1Pod,
						)
					)
						throw new WorkloadKubernetesError("conflict");
				} else if (expected.kind === "Service") {
					// Keep the API-assigned address and version on lawful retries.
					// An owned Service with a different route is drift, not an update.
					if (!resourceSpecMatches(current, expected))
						throw new WorkloadKubernetesError("conflict");
				} else if (
					expected.kind === "ServiceAccount" ||
					expected.kind === "NetworkPolicy" ||
					expected.kind === "Secret"
				) {
					// Kube may add defaulted fields to these owned resources. A
					// matching object is already converged; replacing it can turn a
					// harmless retry into a 409 on immutable/defaulted fields.
					if (!resourceSpecMatches(current, expected))
						throw new WorkloadKubernetesError("conflict");
				} else
					await options.client.replace({
						...expected,
						metadata: {
							...expected.metadata,
							resourceVersion: current.metadata?.resourceVersion,
							uid: current.metadata?.uid,
						},
					});
			};
			if (allocation.desiredState === "stopped") {
				for (const expected of resources) await ensure(expected);
			} else {
				const pod = resources.find((resource) => resource.kind === "Pod");
				if (!pod) throw new WorkloadKubernetesError("policy");
				if (
					allocation.executorDrainIdentity &&
					allocation.executorStartupDeadline !== undefined &&
					Date.now() >= allocation.executorStartupDeadline &&
					!(await options.client.read("Pod", allocation.podName))
				)
					throw new SessionExecutorStartupExpiredV1();
				// PVC, identity, policy, route and Secret are independent. The Pod
				// is the only resource that consumes all of them, so keep it in a
				// second wave while collapsing the control-plane round trips.
				// 成功的兄弟资源已经收敛；失败时要等这一波全部结束再抛，重试不会与
				// 仍在进行的 create / delete / replace 重叠（#3338 review）。
				const settled = await Promise.allSettled(
					resources
						.filter((resource) => resource.kind !== "Pod")
						.map((resource) => ensure(resource)),
				);
				const failure = settled.find(
					(result): result is PromiseRejectedResult =>
						result.status === "rejected",
				);
				if (failure) throw failure.reason;
				if (allocation.workspaceSnapshotProjection?.manifest)
					await writeWorkspaceSnapshotSecretV1(
						options.client,
						allocation.workspaceSnapshotProjection,
						metadata(allocation, sessionSnapshotSecretNameV1(allocation)),
					);
				if (allocation.executorDrainIdentity) {
					if (!allocation.executorStartupDeadline || !pod.metadata)
						throw new WorkloadKubernetesError("policy");
					pod.metadata.annotations = {
						...pod.metadata.annotations,
						[executorStartupDeadlineAnnotationV1]: String(
							allocation.executorStartupDeadline,
						),
					};
				}
				if (allocation.podController)
					await coreBinding(allocation, pod as V1Pod, previous, true);
				else await ensure(pod);
				if (allocation.executorInstance) {
					if (!executorInstanceControl)
						throw new WorkloadKubernetesError("policy");
					const current = await options.client.read<V1Pod>(
						"Pod",
						allocation.podName,
					);
					if (
						!current ||
						!owned(current, pod, allocation) ||
						!podSpecMatches(current, pod as V1Pod)
					)
						throw new WorkloadKubernetesError("conflict");
					await executorInstanceControl.afterPod(current);
				} else if (allocation.executorDrainIdentity)
					await ensureExecutorIdentity(pod, allocation);
				if (allocation.workspaceSnapshotProjection?.manifest) {
					const created = await options.client.read<V1Pod>(
						"Pod",
						allocation.podName,
					);
					if (!created?.metadata?.uid || !owned(created, pod, allocation))
						throw new WorkloadKubernetesError("unavailable");
					await writeWorkspaceSnapshotSecretV1(
						options.client,
						allocation.workspaceSnapshotProjection,
						{
							...metadata(allocation, sessionSnapshotSecretNameV1(allocation)),
							ownerReferences: [
								{
									apiVersion: "v1",
									kind: "Pod",
									name: allocation.podName,
									uid: created.metadata.uid,
									controller: true,
									blockOwnerDeletion: false,
								},
							],
						},
					);
				}
			}
			return {
				sandboxId: allocation.sandboxId,
				generation: allocation.generation,
				resourceFence: allocation.resourceFence,
			};
		},
		async verifyVolumeSource(
			allocation: SessionSandboxAllocationV1,
			previous: readonly SessionSandboxResourceIdentityV1[],
		): Promise<boolean> {
			if (
				options.client.namespace !== allocation.namespace ||
				!allocation.runtime ||
				allocation.checkpoint
			)
				return false;
			const [, expectedPVC, , expectedService, , expectedPod] =
				sessionSandboxResourcesV1({
					...allocation,
					desiredState: "stopped",
					checkpoint: undefined,
				});
			const [pvc, service, pod] = await Promise.all(
				[expectedPVC, expectedService, expectedPod].map(async (expected) => {
					const prior = previous.find(
						(resource) => resource.kind === expected.kind,
					);
					if (
						!prior?.uid ||
						prior.name !== expected.metadata?.name ||
						prior.namespace !== allocation.namespace
					)
						return null;
					const live = await options.client.read(prior.kind, prior.name);
					return live?.metadata?.uid === prior.uid &&
						live.metadata.name === prior.name &&
						live.metadata.namespace === prior.namespace &&
						live.metadata.resourceVersion &&
						!live.metadata.deletionTimestamp
						? live
						: null;
				}),
			);
			if (
				!pvc ||
				!service ||
				!pod ||
				!owned(pvc, expectedPVC, allocation) ||
				!owned(service, expectedService, allocation) ||
				!resourceSpecMatches(pvc, expectedPVC) ||
				!resourceSpecMatches(
					withoutOAuthProvisioning(service, allocation),
					withoutOAuthProvisioning(expectedService, allocation),
				)
			)
				return false;
			const priorController = previous.find(
				(resource) => resource.kind === "Sandbox",
			);
			if (allocation.podController && !priorController) return false;
			const controller = allocation.podController
				? await coreBinding(
						allocation,
						sandboxPod(sessionSandboxResourcesV1(allocation)),
						previous,
						false,
					)
				: undefined;
			return (
				owned(pod, expectedPod, allocation, controller) &&
				(!controller ||
					agentWorkloadPlacementShapeV1(
						allocation.corePlacement,
						(pod as V1Pod).spec,
						true,
					) === "placed") &&
				volumeSourcePodMatches(
					runtimeConnectionConsumerControlPodV1(
						withoutOAuthProvisioning(pod as V1Pod, allocation),
					),
					runtimeConnectionConsumerControlPodV1(
						withoutOAuthProvisioning(expectedPod, allocation),
					),
				)
			);
		},

		async observe(
			allocation: SessionSandboxAllocationV1,
			previous: readonly SessionSandboxResourceIdentityV1[] = [],
			operation:
				| "business"
				| "control"
				| "recover-original"
				| "archive-original" = "business",
			confirmRestore?: (
				evidence: NonNullable<
					SessionSandboxObservationV1["workspaceCheckpointRestore"]
				>,
			) => Promise<boolean>,
			archiveOwnerEnvironmentNames?: readonly string[],
		): Promise<SessionSandboxObservationV1> {
			const archiveReadOnly = operation === "archive-original";
			const purpose =
				operation === "recover-original" || archiveReadOnly
					? "business"
					: operation;
			if (options.client.namespace !== allocation.namespace)
				throw new WorkloadKubernetesError("policy");
			validateAllocation(
				purpose === "control"
					? { ...allocation, desiredState: "stopped" }
					: allocation,
			);
			if (purpose === "business") await validateSkillSource(allocation);
			const resources: SessionSandboxResourceIdentityV1[] = [];
			let status: SessionSandboxObservationV1["status"] =
				allocation.desiredState === "stopped" ? "stopped" : "ready";
			let failureCode: SessionSandboxObservationV1["failureCode"];
			let waitingReason: SessionSandboxObservationV1["waitingReason"];
			let runtimeStarting = false;
			let workspaceSnapshot: SessionSandboxObservationV1["workspaceSnapshot"];
			let restoreEvidence: SessionSandboxObservationV1["workspaceCheckpointRestore"];
			const observeOwnerMetadata =
				archiveReadOnly && allocation.runtime?.custom !== undefined;
			const originalPod = observeOwnerMetadata
				? await options.client.read<V1Pod>("Pod", allocation.podName)
				: null;
			const expectedResources = observeOwnerMetadata
				? renderSessionSandboxResourcesV1(
						allocation,
						requireArchiveOwnerEnvironmentNames(
							allocation,
							originalPod,
							previous,
							archiveOwnerEnvironmentNames,
						),
					)
				: sessionSandboxResourcesV1(
						purpose === "control"
							? { ...allocation, desiredState: "stopped" }
							: allocation,
					);
			// #1481（按 Sandbox 投影 Runtime 输入）之前准备的来源没有模型投影，排空 allocation 的
			// runtime 为 null：当时不创建 Runtime Secret，资源规格也由当时的模板渲染，今天的模板
			// 复现不了。这类来源的 control 观测只按归属标记与 UID 识别（#2885）。
			const preparedBeforeRuntimeInputs =
				purpose === "control" && allocation.runtime === null;
			const observed = await Promise.all(
				expectedResources.map(async (expected) => {
					const kind =
						expected.kind as SessionSandboxResourceIdentityV1["kind"];
					const name = expected.metadata?.name ?? "";
					const current =
						observeOwnerMetadata && kind === "Secret"
							? ((await options.client.readMetadata?.("Secret", name)) ?? null)
							: kind === "Pod" && originalPod
								? originalPod
								: await options.client.read(kind, name);
					return { expected, kind, name, current };
				}),
			);
			if (purpose === "business")
				await assertEgressIsolation(
					allocation,
					expectedResources,
					observed.find(({ kind }) => kind === "Pod")?.current,
				);
			if (operation === "recover-original" || archiveReadOnly) {
				// Reconstruct the original Pod spec only when the recorded Pod still exists.
				// Core Sandbox podTemplate and every other field retain their strict checks.
				const live = observed.find(({ kind }) => kind === "Pod")
					?.current as V1Pod | null;
				const prior = previous.find((resource) => resource.kind === "Pod");
				const host = sandboxPod(expectedResources).spec?.containers[0];
				if (
					prior?.uid &&
					live?.metadata?.uid === prior.uid &&
					prior.namespace === allocation.namespace &&
					prior.name === allocation.podName &&
					host?.env &&
					!live.spec?.containers[0]?.env?.some(
						(e) => e.name === registeredPodUidEnvironment,
					)
				)
					host.env = host.env.filter(
						(e) => e.name !== registeredPodUidEnvironment,
					);
			}
			const needsCoreBinding =
				allocation.podController &&
				allocation.desiredState === "running" &&
				(purpose === "business" ||
					(await options.client.read("Sandbox", allocation.podName)));
			const core = needsCoreBinding
				? await coreBinding(
						allocation,
						purpose === "business"
							? sandboxPod(expectedResources)
							: sandboxPod(sessionSandboxResourcesV1(allocation)),
						previous,
						false,
					)
				: undefined;
			if (core) resources.push(core);
			else if (
				allocation.podController &&
				allocation.desiredState === "running"
			)
				status = "unknown";
			for (const { expected, kind, name, current } of observed) {
				if (
					allocation.desiredState === "stopped" &&
					stoppedAbsentKinds.has(kind)
				) {
					if (current) status = "unknown";
					continue;
				}
				if (
					core &&
					kind === "Pod" &&
					!current &&
					!previous.some((resource) => resource.kind === "Pod")
				) {
					if (status !== "unknown") status = "observed";
					continue;
				}
				if (!current && kind === "Secret" && preparedBeforeRuntimeInputs)
					continue;
				if (
					!current ||
					!owned(
						current,
						expected,
						allocation,
						kind === "Pod" ? core : undefined,
					) ||
					!current.metadata?.uid ||
					!current.metadata.resourceVersion ||
					current.metadata.deletionTimestamp ||
					current.metadata.namespace !== allocation.namespace ||
					current.metadata.name !== name
				) {
					status = "unknown";
					continue;
				}
				if (
					core &&
					kind === "Pod" &&
					agentWorkloadPlacementShapeV1(
						allocation.corePlacement,
						(current as V1Pod).spec,
						true,
					) !== "placed"
				) {
					status = "unknown";
					continue;
				}
				const identity = {
					...(kind === "Pod" && core ? { controllerUid: core.uid } : {}),
					kind,
					namespace: allocation.namespace,
					name,
					uid: current.metadata.uid,
					resourceVersion: current.metadata.resourceVersion,
				};
				resources.push(identity);
				const prior = previous.find((resource) => resource.kind === kind);
				// resourceVersion changes on legitimate writes; UID must retain instance identity.
				if (
					prior &&
					(prior.namespace !== identity.namespace ||
						prior.name !== name ||
						prior.uid !== identity.uid)
				)
					status = "unknown";
				const matches =
					observeOwnerMetadata && kind === "Secret"
						? Boolean(
								prior?.uid &&
									previous.filter((ref) => ref.kind === "Secret").length === 1,
							)
						: preparedBeforeRuntimeInputs ||
							(purpose === "control" && kind === "Pod"
								? podSpecMatches(
										runtimeConnectionConsumerControlPodV1(
											withoutOAuthProvisioning(current as V1Pod, allocation),
										),
										runtimeConnectionConsumerControlPodV1(
											withoutOAuthProvisioning(expected as V1Pod, allocation),
										),
									)
								: resourceSpecMatches(
										purpose === "control"
											? withoutOAuthProvisioning(current, allocation)
											: current,
										purpose === "control"
											? withoutOAuthProvisioning(expected, allocation)
											: withLivePublicationContract(
													current,
													expected,
													allocation,
													options.connectionPublicationProofKey,
												),
									));
				if (!matches) status = "unknown";
				if (kind === "Pod") {
					const pod = current as V1Pod;
					if (matches && purpose === "business" && allocation.checkpoint) {
						const restore = observeWorkspaceCheckpointRestoreV1(
							pod,
							allocation.checkpoint.restore,
						);
						if (restore.status === "complete") restoreEvidence = restore.proof;
						else if (status !== "unknown") {
							status = "observed";
							if (restore.status === "failed")
								failureCode = "workspace.checkpoint_restore";
							else waitingReason = "PodInitializing";
						}
					}
					if (matches && status !== "unknown" && purpose === "business") {
						workspaceSnapshot = workspaceSnapshotPodObservationV1(
							pod,
							allocation.workspaceSnapshotProjection,
						);
						if (workspaceSnapshot?.outcome === "failed") {
							failureCode = "workspace.materialization";
							status = "observed";
						}
						if (
							allocation.workspaceSnapshotProjection &&
							workspaceSnapshot?.outcome !== "completed" &&
							status === "ready"
						)
							status = "observed";
					}
					if (
						status === "ready" &&
						(pod.status?.phase !== "Running" ||
							!pod.status.conditions?.some(
								(condition) =>
									condition.type === "Ready" && condition.status === "True",
							))
					)
						status = "observed";
					if (status === "observed" && failureCode === undefined) {
						// Only the rendered Runtime container is startup evidence; other
						// container statuses never classify this Session (#3922).
						const container = pod.status?.containerStatuses?.find(
							(entry) => entry.name === sessionSandboxRuntimeContainerName,
						);
						const podWaitingReason = container?.state?.waiting?.reason;
						const normalWaitingReason =
							podWaitingReason === "ContainerCreating" ||
							podWaitingReason === "PodInitializing";
						const terminated =
							container?.state?.terminated !== undefined ||
							container?.lastState?.terminated !== undefined ||
							(container?.restartCount ?? 0) > 0;
						if (normalWaitingReason) waitingReason = podWaitingReason;
						if (
							podWaitingReason === "ErrImagePull" ||
							podWaitingReason === "ImagePullBackOff" ||
							podWaitingReason === "InvalidImageName"
						)
							failureCode = "eci.image_pull";
						else if (podWaitingReason === "CreateContainerConfigError")
							failureCode = "runtime.configuration";
						else if (
							(podWaitingReason && !normalWaitingReason) ||
							terminated ||
							pod.status?.phase === "Failed"
						)
							failureCode = "runtime.startup";
						// The Host is still starting: the container runs, is not yet Ready,
						// and has neither restarted nor terminated.
						else if (
							container?.state?.running !== undefined &&
							container.ready !== true
						)
							runtimeStarting = true;
					}
				}
			}
			if (
				!archiveReadOnly &&
				status === "observed" &&
				purpose === "business" &&
				allocation.workspaceSnapshotProjection
			)
				await writeWorkspaceSnapshotSecretV1(
					options.client,
					allocation.workspaceSnapshotProjection,
					metadata(allocation, sessionSnapshotSecretNameV1(allocation)),
				);
			if (
				purpose === "business" &&
				status === "ready" &&
				allocation.executorInstance &&
				(!allocation.executorInstance.adoption ||
					allocation.executorInstance.phase !== "adopted" ||
					allocation.executorInstance.cleanup !== "absent" ||
					!resources.some(
						(r) =>
							r.kind === "Pod" && r.uid === allocation.executorInstance?.podUid,
					))
			)
				status = "observed";
			if (
				!archiveReadOnly &&
				core &&
				status === "ready" &&
				allocation.runtime?.transport !== "paseo-sdk-pod"
			)
				status = "unknown";
			if (
				status === "ready" &&
				purpose === "business" &&
				allocation.checkpoint &&
				(!restoreEvidence ||
					!confirmRestore ||
					!(await confirmRestore(restoreEvidence)))
			) {
				status = "observed";
				failureCode = "workspace.checkpoint_restore";
			}
			return {
				status:
					purpose === "control" && status === "ready" ? "observed" : status,
				...(failureCode === undefined ? {} : { failureCode }),
				...(waitingReason === undefined ? {} : { waitingReason }),
				...(runtimeStarting ? { runtimeStarting: true as const } : {}),
				...(purpose === "business" &&
				status === "ready" &&
				allocation.executorInstance?.adoption
					? {
							executorInstance: {
								attemptId: allocation.executorInstance.attemptId,
								startupRef: allocation.executorInstance.startupRef,
								podUid: allocation.executorInstance.podUid ?? "",
								epoch: allocation.executorInstance.adoption.epoch,
							},
						}
					: {}),
				...(purpose === "business" &&
				status === "ready" &&
				allocation.executorDrainIdentity
					? { executorDrainRequired: true as const }
					: {}),
				...(workspaceSnapshot === undefined ? {} : { workspaceSnapshot }),
				...(status === "ready" && restoreEvidence
					? { workspaceCheckpointRestore: restoreEvidence }
					: {}),
				resources,
			};
		},
		async retireExpiredExecutorStartup(
			allocation: SessionSandboxAllocationV1,
			previous: readonly SessionSandboxResourceIdentityV1[],
			record: (
				resources: readonly SessionSandboxResourceIdentityV1[],
			) => Promise<readonly SessionSandboxResourceIdentityV1[] | null>,
			signal: AbortSignal,
		) {
			if (
				!allocation.executorDrainIdentity ||
				!allocation.executorStartupDeadline ||
				options.client.namespace !== allocation.namespace
			)
				throw new WorkloadKubernetesError("policy");
			const expected = sessionSandboxResourcesV1(allocation);
			const targets: SessionSandboxResourceIdentityV1[] = [];
			for (const kind of ["Service", "Pod"] as const) {
				const want = expected.find((item) => item.kind === kind);
				const name = want?.metadata?.name;
				if (!want || !name) throw new WorkloadKubernetesError("policy");
				const current = await options.client.read(kind, name);
				if (!current) continue;
				const { uid, resourceVersion } = current.metadata ?? {};
				const prior = previous.find((item) => item.kind === kind);
				if (
					!uid ||
					!resourceVersion ||
					!owned(current, want, allocation) ||
					(prior && prior.uid !== uid) ||
					(kind === "Pod" &&
						current.metadata?.annotations?.[
							executorStartupDeadlineAnnotationV1
						] !== String(allocation.executorStartupDeadline))
				)
					throw new WorkloadKubernetesError("conflict");
				targets.push({
					kind,
					namespace: allocation.namespace,
					name,
					uid,
					resourceVersion,
				});
			}
			signal.throwIfAborted();
			const original = await record(targets);
			if (!original) throw new WorkloadKubernetesError("conflict");
			// Close the route before retiring the process. Every delete is scoped
			// to the identities persisted before the first Kubernetes write.
			for (const target of original) {
				signal.throwIfAborted();
				const current = await options.client.read(target.kind, target.name);
				if (!current) continue;
				const want = expected.find((item) => item.kind === target.kind);
				if (
					!want ||
					!owned(current, want, allocation) ||
					current.metadata?.uid !== target.uid ||
					!current.metadata.resourceVersion
				)
					throw new WorkloadKubernetesError("conflict");
				await options.client.delete(current);
				if (await options.client.read(target.kind, target.name))
					throw new WorkloadKubernetesError("unavailable");
			}
			return previous.filter(
				({ kind }) => kind !== "Pod" && kind !== "Service",
			);
		},

		async cleanup(
			allocation: SessionSandboxAllocationV1,
			previous: readonly SessionSandboxResourceIdentityV1[] = [],
			context: {
				readonly sourceGeneration?: number;
				readonly sourceResourceFence?: number;
				readonly targetGeneration?: number;
				readonly targetResourceFence?: number;
				readonly managementFence?: number;
				readonly deletionProgress?: readonly SessionSandboxDeletionProgressV1[];
				readonly recordDeletionProgress?: (
					progress: SessionSandboxDeletionProgressV1,
				) => Promise<"committed" | "stale" | "unknown">;
				readonly collectVolumeUsage?: () => Promise<() => void>;
				/** 来源只记录了部分资源（准备中断，#2918）：未记录且不存在的种类视为从未创建。 */
				readonly partialSource?: boolean;
			} = {},
		): Promise<SessionSandboxStopReceiptV1> {
			if (options.client.namespace !== allocation.namespace)
				throw new WorkloadKubernetesError("policy");
			const recordDeletionProgress = context.recordDeletionProgress;
			if (!recordDeletionProgress)
				throw new WorkloadKubernetesError("unavailable");
			const expectedResources = sessionSandboxResourcesV1({
				...allocation,
				desiredState: "stopped",
			});
			const cleanupResources: KubernetesObject[] = [...expectedResources];
			if (allocation.podController) {
				if (allocation.namespace !== "ack-community-m1-4405")
					throw new WorkloadKubernetesError("policy");
				const sandbox = {
					apiVersion: coreApiVersion,
					kind: "Sandbox",
					metadata: metadata(allocation, allocation.podName),
				};
				const current = await options.client.read<CoreSandbox>(
					"Sandbox",
					allocation.podName,
				);
				const recorded = previous.find((r) => r.kind === "Sandbox");
				const pvc = await options.client.read(
					"PersistentVolumeClaim",
					allocation.pvcName,
				);
				const originalPvc = previous.find(
					(r) => r.kind === "PersistentVolumeClaim",
				);
				const pod = await options.client.read("Pod", allocation.podName);
				if (
					current &&
					(!recorded ||
						!owned(current, sandbox, allocation) ||
						current.metadata?.uid !== recorded.uid ||
						!originalPvc ||
						!pvc ||
						pvc.metadata?.uid !== originalPvc.uid ||
						expectedResources.length !== 6 ||
						!owned(pvc, expectedResources[1], allocation) ||
						current.metadata.annotations?.[pvcUidAnnotation] !==
							originalPvc.uid ||
						current.spec.service !== false ||
						current.spec.volumeClaimTemplates?.length ||
						(pod &&
							!owned(pod, sandboxPod(expectedResources), allocation, recorded)))
				)
					throw new WorkloadKubernetesError("conflict");
				cleanupResources.push(sandbox);
			}
			const previousByKind = new Map(
				previous.map((resource) => [resource.kind, resource]),
			);
			if (
				allocation.checkpoint &&
				(previousByKind.has("PersistentVolumeClaim") ||
					(await options.client.read(
						"PersistentVolumeClaim",
						allocation.pvcName,
					)))
			)
				throw new WorkloadKubernetesError("conflict");
			// #2918：部分来源先确认所有未记录的种类都不存在，再删除任何资源；任一同名对象存在
			// 都失败关闭，不接管也不留下删了一半的状态。
			if (context.partialSource)
				for (const expected of cleanupResources) {
					const kind =
						expected.kind as SessionSandboxResourceIdentityV1["kind"];
					if (previousByKind.has(kind)) continue;
					if (await options.client.read(kind, expected.metadata?.name ?? ""))
						throw new WorkloadKubernetesError("conflict");
				}
			const deletedResources: Array<
				SessionSandboxStopReceiptV1["removed"][number]
			> = [];
			const progressByKind = new Map(
				(context.deletionProgress ?? []).map((entry) => [
					entry.resource.kind,
					entry,
				]),
			);
			const record = async (
				resource: SessionSandboxResourceIdentityV1,
				state: SessionSandboxDeletionProgressV1["state"],
				result: SessionSandboxDeletionProgressV1["deleteCallResult"],
				absence?: SessionSandboxDeletionProgressV1["absence"],
				freshAttempt = false,
			) => {
				const previousProgress = progressByKind.get(resource.kind);
				const progress: SessionSandboxDeletionProgressV1 = {
					schemaVersion: 1,
					state,
					deleteAttemptId: freshAttempt
						? randomUUID()
						: (previousProgress?.deleteAttemptId ?? randomUUID()),
					deleteAttempted: result !== "not-attempted",
					deleteCallResult: result,
					sourceGeneration: context.sourceGeneration ?? allocation.generation,
					resourceFence:
						context.sourceResourceFence ?? allocation.resourceFence,
					managementFence: freshAttempt
						? (context.managementFence ?? 0)
						: (previousProgress?.managementFence ??
							context.managementFence ??
							0),
					resource,
					preconditions: {
						uid: resource.uid,
						resourceVersion: resource.resourceVersion,
					},
					...(absence ? { absence } : {}),
				};
				const status = await recordDeletionProgress(progress);
				if (status !== "committed")
					throw new WorkloadKubernetesError("unavailable");
				progressByKind.set(resource.kind, progress);
			};
			const terminatingRetry = (
				current: KubernetesObject,
				existing: SessionSandboxDeletionProgressV1 | undefined,
			) =>
				!!existing?.deleteAttempted &&
				existing.deleteCallResult !== "failed" &&
				current.metadata?.uid === existing.resource.uid &&
				!!current.metadata.deletionTimestamp;
			const computeKind = allocation.podController ? "Sandbox" : "Pod";
			const publishVolumeUsage =
				previousByKind.has(computeKind) && !progressByKind.has(computeKind)
					? await context.collectVolumeUsage?.()
					: undefined;
			const resources = cleanupResources
				.filter((resource) => resource.kind !== "PersistentVolumeClaim")
				.reverse();
			for (const expected of resources) {
				const kind = expected.kind as SessionSandboxResourceIdentityV1["kind"];
				let existing = progressByKind.get(kind);
				const current = await options.client.read(
					kind,
					expected.metadata?.name ?? "",
				);
				if (!current && existing?.deleteAttempted) {
					const absence = existing.absence ?? {
						kind: existing.resource.kind,
						namespace: existing.resource.namespace,
						name: existing.resource.name,
					};
					await record(
						existing.resource,
						"absent",
						existing.deleteCallResult,
						absence,
					);
					deletedResources.push({
						resource: existing.resource,
						preconditions: existing.preconditions,
						absence,
					});
					continue;
				}
				if (!current) {
					const prior = previousByKind.get(kind);
					// #1481（按 Sandbox 投影 Runtime 输入）之前准备的来源（runtime 为 null）从未创建
					// Runtime Secret：既不在集群里、也没被记录时没有可删除的对象（#2885）。
					if (!prior && kind === "Secret" && allocation.runtime === null)
						continue;
					// #2918：部分准备的来源没有记录、集群里也不存在的种类从未被创建。
					if (!prior && context.partialSource) continue;
					if (!prior) throw new WorkloadKubernetesError("unavailable");
					const identity = existing?.resource ?? prior;
					const absence = {
						kind: identity.kind,
						namespace: identity.namespace,
						name: identity.name,
					};
					if (!existing) {
						await record(identity, "delete-requested", "not-attempted");
						if (kind === computeKind) publishVolumeUsage?.();
					}
					await record(identity, "absent", "unknown", absence);
					deletedResources.push({
						resource: identity,
						preconditions: existing?.preconditions ?? {
							uid: prior.uid,
							resourceVersion: prior.resourceVersion,
						},
						absence,
					});
					continue;
				}
				if (!current) throw new WorkloadKubernetesError("unavailable");
				// Foreground deletion of the Sandbox retires its Pod. The Worker never deletes a Core Pod.
				if (allocation.podController && kind === "Pod")
					throw new WorkloadKubernetesError("conflict");
				if (!owned(current, expected, allocation))
					throw new WorkloadKubernetesError("conflict");
				const prior = previousByKind.get(kind);
				if (
					!prior ||
					prior.uid !== current.metadata?.uid ||
					prior.name !== current.metadata?.name
				)
					throw new WorkloadKubernetesError("conflict");
				const currentResourceVersion = current.metadata?.resourceVersion;
				// Refresh only a known failed conditional delete, after checking the
				// same original instance and complete control-purpose projection.
				if (
					existing?.deleteCallResult === "failed" &&
					existing.deleteAttempted &&
					existing.preconditions.resourceVersion !== currentResourceVersion
				) {
					const actual = withoutOAuthProvisioning(current, allocation);
					const wanted = withoutOAuthProvisioning(expected, allocation);
					const actualPod =
						kind === "Pod"
							? runtimeConnectionConsumerControlPodV1(actual as V1Pod).spec
							: undefined;
					const wantedPod =
						kind === "Pod"
							? runtimeConnectionConsumerControlPodV1(wanted as V1Pod).spec
							: undefined;
					const specMatches =
						kind === "Pod"
							? !!actualPod &&
								!!wantedPod &&
								sdkOrExecutorPodSpecMatches(
									{
										...actualPod,
										shareProcessNamespace:
											actualPod.shareProcessNamespace ?? false,
									},
									{
										...wantedPod,
										shareProcessNamespace:
											wantedPod.shareProcessNamespace ?? false,
									},
								)
							: resourceSpecMatches(actual, wanted);
					if (
						!currentResourceVersion ||
						current.metadata?.deletionTimestamp ||
						current.metadata?.namespace !== allocation.namespace ||
						existing.sourceGeneration !==
							(context.sourceGeneration ?? allocation.generation) ||
						existing.resourceFence !==
							(context.sourceResourceFence ?? allocation.resourceFence) ||
						existing.resource.uid !== current.metadata?.uid ||
						existing.resource.name !== prior.name ||
						existing.resource.namespace !== prior.namespace ||
						existing.resource.controllerUid !== prior.controllerUid ||
						typeof context.managementFence !== "number" ||
						!Number.isSafeInteger(context.managementFence) ||
						context.managementFence < existing.managementFence ||
						stableJson(current.metadata?.ownerReferences ?? []) !==
							stableJson(expected.metadata?.ownerReferences ?? []) ||
						!specMatches
					)
						throw new WorkloadKubernetesError("conflict");
					await record(
						{ ...existing.resource, resourceVersion: currentResourceVersion },
						"delete-requested",
						"not-attempted",
						undefined,
						true,
					);
					existing = progressByKind.get(kind);
				}
				if (
					existing?.deleteAttempted &&
					["unknown", "acknowledged"].includes(existing.deleteCallResult)
				)
					throw new WorkloadKubernetesError("unavailable");
				if (
					existing &&
					(existing.resource.uid !== current.metadata?.uid ||
						(!terminatingRetry(current, existing) &&
							existing.preconditions.resourceVersion !==
								currentResourceVersion))
				)
					throw new WorkloadKubernetesError("conflict");
				const identity = existing
					? existing.resource
					: {
							...prior,
							resourceVersion: currentResourceVersion ?? prior.resourceVersion,
						};
				if (!existing?.deleteAttempted)
					await record(identity, "delete-requested", "not-attempted");
				// The first durable delete intent owns the best-effort observation.
				if (!existing && kind === computeKind) publishVolumeUsage?.();
				if (terminatingRetry(current, existing))
					throw new WorkloadKubernetesError("unavailable");
				let callResult: SessionSandboxDeletionProgressV1["deleteCallResult"];
				try {
					if (!options.client.deleteResult)
						throw new WorkloadKubernetesError("unavailable");
					const result = await options.client.deleteResult(current);
					callResult = result === "absent" ? "unknown" : result;
				} catch (error) {
					if (existing?.deleteCallResult !== "acknowledged")
						await record(
							identity,
							"unknown",
							error instanceof WorkloadKubernetesError &&
								error.code !== "unavailable"
								? "failed"
								: "unknown",
						);
					throw error;
				}
				await record(identity, "delete-requested", callResult);
				if (await options.client.read(kind, expected.metadata?.name ?? ""))
					throw new WorkloadKubernetesError("unavailable");
				await record(identity, "absent", callResult, {
					kind,
					namespace: identity.namespace,
					name: identity.name,
				});
				deletedResources.push({
					resource: {
						...prior,
						resourceVersion:
							current.metadata?.resourceVersion ?? prior.resourceVersion,
					},
					preconditions: {
						uid: current.metadata?.uid ?? prior.uid,
						resourceVersion:
							current.metadata?.resourceVersion ?? prior.resourceVersion,
					},
					absence: {
						kind: prior.kind,
						namespace: prior.namespace,
						name: prior.name,
					},
				});
			}
			const expectedKinds = new Set(
				cleanupResources.map((resource) => resource.kind),
			);
			for (const prior of previous) {
				if (
					prior.kind === "PersistentVolumeClaim" ||
					expectedKinds.has(prior.kind)
				)
					continue;
				const expected: KubernetesObject = {
					apiVersion: prior.kind === "StatefulSet" ? "apps/v1" : undefined,
					kind: prior.kind,
					metadata: {
						namespace: prior.namespace,
						name: prior.name,
						labels: { ...labels(allocation) },
						annotations: {
							...sessionSandboxIdentityAnnotationsV1(allocation),
							"agent-infra.agora.io/fence": String(allocation.resourceFence),
							"agent-infra.agora.io/managed": "session-sandbox-v1",
						},
					},
				};
				const existing = progressByKind.get(prior.kind);
				const current = await options.client.read(prior.kind, prior.name);
				if (!current && existing?.deleteAttempted) {
					const absence = existing.absence ?? {
						kind: existing.resource.kind,
						namespace: existing.resource.namespace,
						name: existing.resource.name,
					};
					await record(
						existing.resource,
						"absent",
						existing.deleteCallResult,
						absence,
					);
					deletedResources.push({
						resource: existing.resource,
						preconditions: existing.preconditions,
						absence,
					});
					continue;
				}
				if (!current) {
					const identity = existing?.resource ?? prior;
					const absence = {
						kind: identity.kind,
						namespace: identity.namespace,
						name: identity.name,
					};
					if (!existing)
						await record(identity, "delete-requested", "not-attempted");
					await record(identity, "absent", "unknown", absence);
					deletedResources.push({
						resource: identity,
						preconditions: existing?.preconditions ?? {
							uid: prior.uid,
							resourceVersion: prior.resourceVersion,
						},
						absence,
					});
					continue;
				}
				if (
					!current ||
					!owned(current, expected, allocation) ||
					current.metadata?.uid !== prior.uid ||
					!current.metadata.resourceVersion
				)
					throw new WorkloadKubernetesError("conflict");
				if (
					existing &&
					(existing.resource.uid !== current.metadata?.uid ||
						(!terminatingRetry(current, existing) &&
							existing.preconditions.resourceVersion !==
								current.metadata.resourceVersion))
				)
					throw new WorkloadKubernetesError("conflict");
				if (
					existing?.deleteAttempted &&
					["unknown", "acknowledged"].includes(existing.deleteCallResult)
				)
					throw new WorkloadKubernetesError("unavailable");
				const identity = existing
					? existing.resource
					: {
							...prior,
							resourceVersion: current.metadata.resourceVersion,
						};
				if (!existing?.deleteAttempted)
					await record(identity, "delete-requested", "not-attempted");
				if (terminatingRetry(current, existing))
					throw new WorkloadKubernetesError("unavailable");
				let callResult: SessionSandboxDeletionProgressV1["deleteCallResult"];
				try {
					if (!options.client.deleteResult)
						throw new WorkloadKubernetesError("unavailable");
					const result = await options.client.deleteResult(current);
					callResult = result === "absent" ? "unknown" : result;
				} catch (error) {
					if (existing?.deleteCallResult !== "acknowledged")
						await record(
							identity,
							"unknown",
							error instanceof WorkloadKubernetesError &&
								error.code !== "unavailable"
								? "failed"
								: "unknown",
						);
					throw error;
				}
				await record(identity, "delete-requested", callResult);
				if (await options.client.read(prior.kind, prior.name))
					throw new WorkloadKubernetesError("unavailable");
				await record(identity, "absent", callResult, {
					kind: prior.kind,
					namespace: identity.namespace,
					name: identity.name,
				});
				deletedResources.push({
					resource: {
						...prior,
						resourceVersion: current.metadata.resourceVersion,
					},
					preconditions: {
						uid: prior.uid,
						resourceVersion: current.metadata.resourceVersion,
					},
					absence: {
						kind: prior.kind,
						namespace: prior.namespace,
						name: prior.name,
					},
				});
			}

			const snapshotSource = {
				...allocation,
				generation: context.sourceGeneration ?? allocation.generation,
				resourceFence: context.sourceResourceFence ?? allocation.resourceFence,
			};
			const snapshotName = sessionSnapshotSecretNameV1(snapshotSource);
			const snapshotSecret = await options.client.read<V1Secret>(
				"Secret",
				snapshotName,
			);
			if (snapshotSecret) {
				const snapshotPod = deletedResources.find(
					({ resource }) => resource.kind === "Pod",
				)?.resource;
				if (
					!snapshotPod ||
					!owned(
						snapshotSecret,
						{
							apiVersion: "v1",
							kind: "Secret",
							metadata: metadata(snapshotSource, snapshotName),
						},
						snapshotSource,
						snapshotPod,
					)
				)
					throw new WorkloadKubernetesError("conflict");
				await options.client.delete(snapshotSecret);
				if (await options.client.read("Secret", snapshotName))
					throw new WorkloadKubernetesError("unavailable");
			}
			const pvcExpected = expectedResources.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			);
			const receipt = {
				schemaVersion: 1 as const,
				sandboxId: allocation.sandboxId,
				sessionId: allocation.sessionId,
				sourceGeneration: context.sourceGeneration ?? allocation.generation,
				sourceResourceFence:
					context.sourceResourceFence ?? allocation.resourceFence,
				targetGeneration: context.targetGeneration ?? allocation.generation,
				targetResourceFence:
					context.targetResourceFence ?? allocation.resourceFence,
				removed: deletedResources,
			};
			if (allocation.checkpoint) return { ...receipt, retainedPVC: null };
			if (!pvcExpected) throw new WorkloadKubernetesError("policy");
			const pvc = await options.client.read(
				"PersistentVolumeClaim",
				pvcExpected.metadata?.name ?? "",
			);
			const pvcPrior = previousByKind.get("PersistentVolumeClaim");
			// #2918：部分准备的来源从未记录 PVC 时，集群里也不能有同名 PVC（未记录的对象一律
			// 失败关闭，不接管）；回执不保留 PVC。
			if (context.partialSource && !pvcPrior) {
				if (pvc) throw new WorkloadKubernetesError("conflict");
				return { ...receipt, retainedPVC: null };
			}
			if (
				!pvc ||
				!pvcPrior ||
				!owned(pvc, pvcExpected, allocation) ||
				pvc.metadata?.uid !== pvcPrior.uid ||
				!pvc.metadata.resourceVersion
			)
				throw new WorkloadKubernetesError("conflict");
			return {
				...receipt,
				retainedPVC: {
					...pvcPrior,
					resourceVersion: pvc.metadata.resourceVersion,
				},
			};
		},
	};
}
