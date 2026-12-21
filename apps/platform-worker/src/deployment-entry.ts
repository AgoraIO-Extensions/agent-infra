import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
	type WorkspaceCheckpointPodProfileV1,
	WorkspaceCheckpointPodProfileV1Schema,
} from "@agent-infra/contracts/files";
import {
	ClaudePaseoCandidateTargetV1Schema,
	previewCandidateDecisionPath,
	RuntimeOAuthConfigurationV1Schema,
} from "@agent-infra/contracts/runtime";
import { resolveCurrentTaskUserV1 } from "@agent-infra/identity";
import { bindStandardTemplateRegistryDeploymentV1 } from "@agent-infra/image-registry/deployment";
import {
	type AgentDefaultRelayKeyEndpointPolicyV1,
	paseoStdioCandidateIdentityV1,
	previewCandidateDecisionTokenFile,
	previewCandidateSha256,
	readSdkSessionWriteApprovalsV1,
} from "@agent-infra/model-catalog";
import { requireEvaluationObjectStorageV1 } from "@agent-infra/object-storage";
import {
	ConversationRuntimeHostError,
	captureConnectionConsumerRegistrationPolicyV1,
	ordinaryWorkerCapacitySha256V1,
	parseEvaluationExperimentPolicyV1,
	parseEvaluationPolicyV1,
	parseSessionSandboxReserveConfigurationV1,
	resolveWorkerEffectiveEgressV1,
	type SessionSandboxReserveConfigurationV1,
	type SessionWorkspaceRetentionPolicyV1,
	sessionRecoveryEffectiveConfigurationSha256V1,
	sessionRecoveryScopedWriterConfigurationSha256V1,
	sessionSandboxReserveDigestV1,
} from "@agent-infra/platform-core";
import {
	decideConnectionManualInstallationDeploymentV1,
	openPostgresConversationDispatchStoreV1,
	PostgresAgentConfigurationQueryV1,
	PostgresConnectionManualAssociationReaderV1,
	PostgresEvaluationTaskAuthorityV1,
	PostgresSessionOwnerSecretStoreV1,
	PostgresWorkspaceCheckpointStoreV1,
	readClaudePaseoWithdrawalSessionsV1,
	readConnectionManualInstallationEnvironmentV1,
	readConnectionSystemAccessEnvironmentConfigurationV1,
	readPaseoStdioWithdrawalSessionsV1,
} from "@agent-infra/platform-store";
import {
	agentWorkloadPlacementEnvironmentV1,
	agentWorkloadPlacementFromEnvironmentV1,
	maintenancePlacementEnvironmentV1,
	maintenancePlacementFromEnvironmentV1,
	sessionRuntimePlacementEnvironmentV1,
	sessionRuntimePlacementFromEnvironmentV1,
} from "./agent-workload-placement.js";
import {
	sessionSandboxResourceCostsV1,
	validateSessionExecutorResourceCostsV1,
} from "./codex-session-executor.js";
import {
	createRuntimeConnectionConsumerSnapshotV1,
	createRuntimeConnectionInstallationRevisionV1,
	runtimeConnectionInstallationOAuthPublicationForAgentV1,
	runtimeConnectionUnconfiguredForAgentV1,
} from "./connection-consumer-projection.js";
import { createConnectionInstallationPrincipalBindingsV1 } from "./connection-installation-principal-bindings.js";
import {
	assembleConnectionManualInstallationWorkerV1,
	ConnectionManualInstallationWorkerUnavailableErrorV1,
	connectionManualInstallationBootstrapV1,
} from "./connection-manual-installation-deployment.js";
import {
	type ConnectionManualPublicationV1,
	connectionManualPublicationContractEnvironmentV1,
	parseConnectionManualPublicationContractV1,
} from "./connection-manual-publication.js";
import {
	bindCurrentConnectionInstallationAuthorizationV1,
	type ConnectionConsumerBindingsResolverV1,
	openStartupConnectionDeliveryGuardV1,
	readConnectionConsumerSourceSelectionV1,
	resolveRegisteredConnectionConsumerBindingsV1,
} from "./connection-registration-bindings.js";
import * as conversationDeployment from "./conversation-deployment.js";
import type { ConversationRuntimeOptionsV2 } from "./conversation-runtime.js";
import {
	bindHostnameRouteConfigurationV1,
	readHostnameRouteConfigurationV1,
} from "./hostname-route-configuration.js";
import { createWorkerKubernetesClientV1 } from "./kubernetes-client.js";
import { createSessionMaintenanceViews } from "./maintenance-session-view.js";
import { createMaintenancePty } from "./maintenance-terminal-gateway.js";
import {
	createPlatformNativeMetadataGatewayAssemblyV1,
	type PlatformWorkerNativeMetadataGatewayPortsV1,
} from "./native-metadata-deployment-assembly.js";
import { observeAssembledWorkerNetworkMount } from "./network-mount-observation.js";
import type { WecomEmployeeConfiguration } from "./oidc-wecom-identity.js";
import { verifyPaseoStdioWithdrawalHostsV1 } from "./paseo-stdio-withdrawal.js";
import {
	createPreviewCandidateDecisionApp,
	createWorkerPreviewCandidateAdoptionV1,
} from "./preview-candidate-adoption.js";
import {
	createPlatformRuntimeModelDirectoryGatewayV1,
	createPlatformRuntimeModelDirectoryPortsV1,
	createPlatformRuntimeModelDirectoryResolverV1,
	type PlatformWorkerRuntimeModelDirectoryDeploymentPortsV1,
} from "./runtime-model-directory-deployment.js";
import type { PlatformWorkerInternalGatewayServerOptionsV1 } from "./runtime-native-metadata-server.js";
import { runtimeRecoveryBudgetMs } from "./runtime-recovery-budget.js";
import { createProductionSavedKeyCandidatesReaderV1 } from "./saved-key-candidates-production.js";
import { createWorkerSavedKeyCandidatesApp } from "./saved-key-candidates-service.js";
import { createSavedPersonalKeyConfirmationV1 } from "./saved-personal-key-confirmation.js";
import { isNativeMetadataWorkerOriginV1 } from "./session-workload-adapter.js";
import { startSessionWorkspaceRetention } from "./session-workspace-retention.js";
import { sigCoreSdkTrialImageFromDeployment } from "./sig-core-sdk-trial.js";
import {
	recoverWorkerTemplateReleasesV1,
	workerTemplateBindingsForAgentV1,
} from "./single-agent-template-binding.js";
import {
	type DeploymentSkillMaterializerFactoryV1,
	resolveDeploymentSkillMaterializerV1,
} from "./skill-materializer-assembly.js";
import {
	createDeploymentSkillHubMaterializerFactoryV1,
	type DeploymentSkillMaterializationConfigurationV1,
} from "./skill-materializer-production-assembly.js";
import { createWecomDeploymentCoordinatorV1 } from "./wecom-deployment.js";
import {
	createProductionWorkloadWorkerOptionsV1,
	createWorkloadReadinessAuthorizationV1,
} from "./workload-deployment.js";
import {
	createSessionSandboxWorkerPolicyV1,
	createWorkloadReadinessLedgerV1,
	sessionRecoveryConversationAdmissionsV1,
	workloadResourceConfigurationHashV1,
} from "./workload-runtime.js";

type WorkerCredentials = {
	readonly serviceToken: string;
	readonly relayKeyDecryptionKeys?: readonly {
		readonly keyVersion: string;
		readonly privateKeyPkcs8DerBase64: string;
	}[];
};

type WorkloadInput = Parameters<
	typeof createProductionWorkloadWorkerOptionsV1
>[0];
type WorkloadScoringOptions = NonNullable<WorkloadInput["evaluationScoring"]>;

type DeploymentConfiguration = (
	| WorkerCredentials
	| {
			readonly workerCredentialSource: "mounted";
	  }
) & {
	readonly relayAuthorizationIssuer?: {
		supports(id: string, revision: number, origin: string): boolean;
		issue: NonNullable<
			Parameters<
				import("@agent-infra/platform-store").PostgresRelayKeyVersionStoreV1["readForExecution"]
			>[2]
		>;
	};
	readonly oidcEmployees?: WecomEmployeeConfiguration;
	readonly maintenanceAcsNetworkEvidence?: import("./maintenance-terminal-workload.js").MaintenanceWorkloadOptions["maintenanceAcsNetworkEvidence"];
	readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
	readonly sessionWorkspaceRetention?: Omit<
		SessionWorkspaceRetentionPolicyV1,
		"namespace" | "minimumStoppedMs"
	> & {
		readonly archiveAfterDays: number;
		readonly finalDeleteAfterDays: number;
	};
	readonly sessionSandboxReserves?: SessionSandboxReserveConfigurationV1;
	readonly automaticTemplatePublications?: readonly import("./template-publication-worker.js").WorkerTemplatePublicationV1[];
	readonly evaluationPolicy?: {
		data: () => Promise<
			import("@agent-infra/platform-core").EvaluationPolicyV1
		>;
		experiment: () => Promise<unknown>;
	};
	readonly workloadInput: Omit<
		WorkloadInput,
		"workerId" | "runtimeProbe" | "databaseUrl" | "evaluationScoring"
	> & {
		readonly evaluationScoring?: Pick<
			WorkloadScoringOptions,
			"catalog" | "batchSize" | "leaseMs" | "retryDelayMs"
		>;
	};
	readonly signing: ConversationRuntimeOptionsV2["signing"];
	readonly directory: ConversationRuntimeOptionsV2["directory"];
	readonly archiveUserDirectory?: ConversationRuntimeOptionsV2["directory"];
	readonly wecom: unknown;
	readonly connectionConsumerProfile?: unknown;
	readonly connectionConsumerApproval?: unknown;
	/**
	 * Removed (Spec §13.5.7): per-Agent Consumers come only from associations. Supplying
	 * this or a per-Agent installation map closes Connection for this Worker.
	 */
	readonly connectionConsumerProfilesByAgent?: Record<
		string,
		{
			readonly profile: unknown;
			readonly approval: unknown;
			readonly oauthClientBinding?: unknown;
		}
	>;
	/**
	 * Deployment-owned nonsecret profile and protected installation-supply input.
	 * The automatic source passes verified persistent associations as the second
	 * argument for readonly resolution, without Consumer/client mutations. Consumer secrets
	 * and user tokens stay in the protected Host boundary. Each returned entry
	 * uses the same Agent key for its profile, approval and installation supply.
	 */
	readonly resolveConnectionConsumerBindingsByAgent?: ConnectionConsumerBindingsResolverV1;
	readonly ownerConnectionBindings?: unknown;
	readonly ownerConnectionBindingConfiguration?: unknown;
	/** Optional single-Session OAuth bootstrap; selected only for matching claim scope. */
	readonly connectionOAuthProvisioning?: import("./session-workload-adapter.js").SessionSandboxOAuthProvisioningV1;
	/**
	 * #4199 C2: Session Sandbox install transport only (port, Worker origin, API
	 * selector, Secret references). System access, approval and `clientName` come
	 * from the exception gate, never from here.
	 */
	readonly connectionInstallBootstrap?: unknown;
	/** #4199 C2: the §13.5.1 exception approval record; the env projection is the fallback. */
	readonly connectionConsistencyExceptionApproval?: unknown;
	readonly connectionManualInstallationClientName?: unknown;
	readonly connectionInstallWorker?: {
		readonly hostCaFile: string;
		readonly readbackCertFile: string;
		readonly readbackKeyFile: string;
		readonly keyring: Parameters<
			typeof import("@agent-infra/secret-store/worker").createSecretKeyringDecryptorV1
		>[0];
	};
	readonly connectionInstallationSupply?: unknown;
	readonly connectionInstallationSuppliesByAgent?: Record<string, unknown>;
	readonly connectionInstallation?: {
		readonly configuration?: NonNullable<
			ConversationRuntimeOptionsV2["connectionInstallation"]
		>["configuration"];
		readonly configurationsByAgent?: NonNullable<
			ConversationRuntimeOptionsV2["connectionInstallation"]
		>["configurationsByAgent"];
		readonly configurationsByAgentAndPrincipal?: NonNullable<
			ConversationRuntimeOptionsV2["connectionInstallation"]
		>["configurationsByAgentAndPrincipal"];
		readonly principalBindingsByAgentAndPrincipal?: unknown;
		readonly authorize?: NonNullable<
			ConversationRuntimeOptionsV2["connectionInstallation"]
		>["authorize"];
		readonly principalBindingsByAgent?: unknown;
		/** Explicit deployment choice; existing OAuth/PAT exports remain unchanged. */
		readonly publishOAuth?: boolean;
	};
	/** Deployment-owned object-storage/Store assembly for the existing Worker seam. */
	readonly createSkillMaterializer?: DeploymentSkillMaterializerFactoryV1;
	/** Optional production Store/object-storage Skill materialization assembly. */
	readonly skillMaterialization?: DeploymentSkillMaterializationConfigurationV1;
	readonly nativeMetadataGateway?: PlatformWorkerNativeMetadataGatewayPortsV1;
	readonly modelDirectory?: PlatformWorkerRuntimeModelDirectoryDeploymentPortsV1;
	/** Deployment-owned saved-Key candidate reader; it keeps decryptor access in Worker. */
	readonly savedKeyCandidates?: PlatformWorkerInternalGatewayServerOptionsV1;
	readonly confirmPersonalRelayKeyUsage?: Parameters<
		typeof createSavedPersonalKeyConfirmationV1
	>[0]["confirmUsage"];
	readonly savedKeyCandidatesPolicy?: AgentDefaultRelayKeyEndpointPolicyV1 & {
		readonly port?: number;
		readonly hostname?: string;
		readonly catalogRevision: string;
		readonly validation: Parameters<
			typeof import("@agent-infra/model-catalog")["createPersonalRelayKeyValidatorV1"]
		>[0];
		readonly fetch?: typeof fetch;
	};
};

type ResolvedConnectionInstallation = NonNullable<
	DeploymentConfiguration["connectionInstallation"]
> & {
	readonly bindPrincipal: ReturnType<
		typeof createConnectionInstallationPrincipalBindingsV1
	>;
};

function resolveConnectionInstallation(
	value: unknown,
): ResolvedConnectionInstallation | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("CONNECTION_INSTALLATION_UNAVAILABLE");
	const candidate = value as Record<string, unknown>;
	if (
		candidate.publishOAuth !== undefined &&
		typeof candidate.publishOAuth !== "boolean"
	)
		throw new Error("CONNECTION_INSTALLATION_UNAVAILABLE");
	if (
		candidate.authorize !== undefined &&
		(candidate.principalBindingsByAgent !== undefined ||
			candidate.principalBindingsByAgentAndPrincipal !== undefined)
	)
		throw new Error("CONNECTION_INSTALLATION_UNAVAILABLE");
	// Spec §13.5.7: per-Agent and per-user installation configuration is generated from
	// associations and client registration receipts, never supplied by deployment.
	if (
		[
			"configurationsByAgent",
			"configurationsByAgentAndPrincipal",
			"principalBindingsByAgentAndPrincipal",
		].some((key) => Object.hasOwn(candidate, key))
	)
		throw new Error("CONNECTION_INSTALLATION_UNAVAILABLE");
	if (
		!Object.hasOwn(candidate, "configuration") ||
		Object.keys(candidate).some(
			(key) =>
				![
					"configuration",
					"authorize",
					"principalBindingsByAgent",
					"publishOAuth",
				].includes(key),
		) ||
		(candidate.authorize !== undefined &&
			typeof candidate.authorize !== "function")
	)
		throw new Error("CONNECTION_INSTALLATION_UNAVAILABLE");
	try {
		const configuration = RuntimeOAuthConfigurationV1Schema.parse(
			structuredClone(candidate.configuration),
		);
		return {
			publishOAuth: candidate.publishOAuth === true,
			configuration,
			authorize: candidate.authorize as NonNullable<
				ConversationRuntimeOptionsV2["connectionInstallation"]
			>["authorize"],
			bindPrincipal: createConnectionInstallationPrincipalBindingsV1({
				configuration,
				principalBindingsByAgent: candidate.principalBindingsByAgent,
			}),
		};
	} catch {
		throw new Error("CONNECTION_INSTALLATION_UNAVAILABLE");
	}
}

// Deployment-owned code supplies current IdentityAdapter facts and Worker-only material.
// The adjacent configuration.mjs is mounted by the deployment, never bundled into the image.
const configuration = (await import(
	new URL("./configuration.mjs", import.meta.url).href
)) as DeploymentConfiguration;
const issueRelayAuthorization: NonNullable<
	DeploymentConfiguration["relayAuthorizationIssuer"]
>["issue"] = (source) => {
	const issuer = configuration.relayAuthorizationIssuer;
	if (
		!issuer?.supports(source.serviceId, source.serviceRevision, source.origin)
	)
		throw new Error("Relay issuer unavailable");
	return issuer.issue(source);
};
function resolveWorkerCredentials(
	config: DeploymentConfiguration,
	keyring: DeploymentConfiguration["workloadInput"]["keyring"],
): WorkerCredentials {
	if (!("workerCredentialSource" in config)) return config;
	const tokenFile = process.env.PLATFORM_WORKER_SERVICE_TOKEN_FILE;
	if (config.workerCredentialSource !== "mounted" || !tokenFile)
		throw new Error("WORKER_RUNTIME_CREDENTIALS_UNAVAILABLE");
	try {
		const token = readFileSync(tokenFile, "utf8");
		if (!/^[\x21-\x7e]{1,8192}$/u.test(token))
			throw new Error("Invalid service token");
		return { serviceToken: token, relayKeyDecryptionKeys: keyring.keys };
	} catch {
		throw new Error("WORKER_RUNTIME_CREDENTIALS_UNAVAILABLE");
	}
}
const {
	sessionSandboxReserves: configuredSessionSandboxReservesFromModule,
	workspaceCheckpointProfile: configuredWorkspaceCheckpointProfile,
	automaticTemplatePublications,
	evaluationPolicy,
	workloadInput: configuredWorkloadInputFromModule,
	signing,
	directory: configuredDirectory,
	archiveUserDirectory: configuredArchiveUserDirectory,
	oidcEmployees,
	wecom,
	connectionConsumerProfile,
	connectionConsumerApproval,
	connectionConsumerProfilesByAgent: removedConnectionConsumerProfilesByAgent,
	resolveConnectionConsumerBindingsByAgent,
	ownerConnectionBindings,
	ownerConnectionBindingConfiguration,
	connectionInstallationSupply,
	connectionInstallationSuppliesByAgent:
		removedConnectionInstallationSuppliesByAgent,
	connectionInstallation: configuredConnectionInstallation,
	connectionOAuthProvisioning: configuredConnectionOAuthProvisioning,
	connectionInstallBootstrap: configuredConnectionInstallBootstrap,
	connectionInstallWorker: configuredConnectionInstallWorker,
	connectionConsistencyExceptionApproval,
	connectionManualInstallationClientName,
	createSkillMaterializer,
	skillMaterialization,
	nativeMetadataGateway: configuredNativeMetadataGateway,
	modelDirectory,
	savedKeyCandidates,
	savedKeyCandidatesPolicy,
	confirmPersonalRelayKeyUsage,
} = configuration;

if (
	ownerConnectionBindings !== undefined ||
	ownerConnectionBindingConfiguration !== undefined
)
	throw new Error("CONNECTION_OWNER_SUPPLY_REQUIRES_PREPARE");

// Capture one immutable declaration/byte digest for the Worker and normal RO entry.
const hostnameRouteConfigurationSource = readHostnameRouteConfigurationV1();
function captureWorkloadInput(config: DeploymentConfiguration) {
	if (!("workerCredentialSource" in config)) return config.workloadInput;
	try {
		return { ...config.workloadInput };
	} catch {
		throw new Error("WORKER_RUNTIME_CREDENTIALS_UNAVAILABLE");
	}
}
const sessionRuntimePlacement = sessionRuntimePlacementFromEnvironmentV1(
	process.env[sessionRuntimePlacementEnvironmentV1],
	Object.hasOwn(
		configuredWorkloadInputFromModule.policy,
		"sessionRuntimePlacement",
	),
);
const configuredWorkloadInput = {
	...captureWorkloadInput(configuration),
	registry: bindStandardTemplateRegistryDeploymentV1(
		configuredWorkloadInputFromModule.registry,
		process.env.AGENT_INFRA_STANDARD_TEMPLATE_REGISTRY,
	),
	policy: {
		...bindHostnameRouteConfigurationV1(
			configuredWorkloadInputFromModule.policy,
			hostnameRouteConfigurationSource?.configuration,
			process.env.PLATFORM_WORKER_NAMESPACE ??
				configuredWorkloadInputFromModule.policy.namespace,
		),
		...(sessionRuntimePlacement ? { sessionRuntimePlacement } : {}),
	},
};

const { serviceToken, relayKeyDecryptionKeys } = resolveWorkerCredentials(
	configuration,
	configuredWorkloadInput.keyring,
);

function reserveConfigurationFromDeploymentFile():
	| SessionSandboxReserveConfigurationV1
	| undefined {
	const file =
		process.env.PLATFORM_WORKER_SESSION_RESERVES_FILE ??
		"/var/run/agent-infra/deployment/session-reserves.json";
	if (!existsSync(file)) {
		if (process.env.PLATFORM_WORKER_SESSION_RESERVES_FILE !== undefined)
			throw new Error("SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_MISSING");
		return undefined;
	}
	try {
		return JSON.parse(
			readFileSync(file, "utf8"),
		) as SessionSandboxReserveConfigurationV1;
	} catch {
		throw new Error("SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_INVALID");
	}
}

// A mounted capsule file must not be shadowed by a stale module export.
const configuredSessionSandboxReservesFromFile =
	reserveConfigurationFromDeploymentFile();
const configuredSessionSandboxReserves =
	configuredSessionSandboxReservesFromFile ??
	configuredSessionSandboxReservesFromModule;
const { sourceSha: _reserveSource, ...reserveConfiguration } =
	(configuredSessionSandboxReserves ??
		{}) as SessionSandboxReserveConfigurationV1 & { sourceSha?: string };
const workspaceCheckpointProfile =
	WorkspaceCheckpointPodProfileV1Schema.optional().parse(
		configuredWorkspaceCheckpointProfile,
	);

const sessionSandboxReserves =
	configuredSessionSandboxReserves === undefined
		? undefined
		: parseSessionSandboxReserveConfigurationV1(
				reserveConfiguration as SessionSandboxReserveConfigurationV1,
			);
if (
	sessionRuntimePlacement &&
	(sessionSandboxReserves?.profiles.length ?? 0) > 0
)
	throw new Error("ACS_SESSION_RESERVES_UNSUPPORTED");
if (
	configuredSessionSandboxReservesFromFile !== undefined &&
	configuredSessionSandboxReservesFromModule !== undefined &&
	sessionSandboxReserveDigestV1(sessionSandboxReserves) !==
		sessionSandboxReserveDigestV1(
			parseSessionSandboxReserveConfigurationV1(
				configuredSessionSandboxReservesFromModule,
			),
		)
) {
	throw new Error("SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_CONFLICT");
}

// Reject an undercharged executor tuple before opening Store or Kubernetes adapters.
if (configuredWorkloadInput.policy.codexSessionExecutor !== undefined)
	validateSessionExecutorResourceCostsV1(
		configuredWorkloadInput.policy,
		workloadResourceConfigurationHashV1(configuredWorkloadInput.policy),
		sessionSandboxReserves,
	);

/** Private deployment readback: the same loader as the production reserve loop. */
export function readPlatformSessionReserveDeploymentV1() {
	const policy = configuredWorkloadInput.policy;
	return {
		source:
			configuredSessionSandboxReservesFromFile === undefined
				? "module"
				: "file",
		sourceSha:
			(
				configuredSessionSandboxReservesFromFile as
					| (SessionSandboxReserveConfigurationV1 & { sourceSha?: string })
					| undefined
			)?.sourceSha ?? null,
		configuration: sessionSandboxReserves ?? null,
		configurationHash:
			configuredSessionSandboxReservesFromFile === undefined
				? null
				: sessionSandboxReserveDigestV1(
						configuredSessionSandboxReservesFromFile,
					),
		policy: {
			namespace: policy.namespace,
			resourceProfileRef: policy.resourceProfileRef,
			...(policy.sessionRuntimePlacement
				? { sessionRuntimePlacement: policy.sessionRuntimePlacement }
				: {}),
			resources: policy.resources,
			...(policy.codexSessionExecutor
				? { codexSessionExecutor: policy.codexSessionExecutor }
				: {}),
			storageSize: policy.storageSize,
		},
		resourceCosts: sessionSandboxResourceCostsV1(policy),
	};
}

// #4351: file exchange and native metadata egress are resolved by the shared
// function the ACK NetworkPolicy preflight digests (platform-core).
const effectiveWorkerEgress = resolveWorkerEffectiveEgressV1({
	policy: configuredWorkloadInput.policy,
	nativeMetadataGateway: configuredNativeMetadataGateway,
	environment: process.env,
});
const nativeMetadataGatewayPort =
	effectiveWorkerEgress.nativeMetadataGatewayPort;
const configuredNativeMetadataWorkerOrigin =
	process.env.PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_ORIGIN;
if (
	configuredNativeMetadataWorkerOrigin !== undefined &&
	!isNativeMetadataWorkerOriginV1(configuredNativeMetadataWorkerOrigin)
)
	throw new Error(
		"PLATFORM_WORKER_NATIVE_METADATA_GATEWAY_CONFIGURATION_INVALID",
	);
const nativeMetadataWorkerOrigin =
	configuredNativeMetadataWorkerOrigin ??
	"http://platform-worker-native-metadata";
const nativeMetadataGateway =
	nativeMetadataGatewayPort === undefined
		? undefined
		: {
				...configuredNativeMetadataGateway,
				port: nativeMetadataGatewayPort,
				...(configuredNativeMetadataGateway?.current ||
				configuredNativeMetadataGateway?.platformApiCurrent ||
				!process.env.PLATFORM_WORKER_NATIVE_METADATA_PLATFORM_API_ORIGIN
					? {}
					: {
							platformApiCurrent: {
								baseUrl:
									process.env
										.PLATFORM_WORKER_NATIVE_METADATA_PLATFORM_API_ORIGIN,
								serviceToken,
							},
						}),
			};
const fileExchangeOrigin = effectiveWorkerEgress.fileExchangeOrigin;
const fileExchangeEgress = effectiveWorkerEgress.policy.fileExchangeEgress;
const runtimeAuth =
	configuredWorkloadInput.policy.runtimeAuth === undefined
		? undefined
		: {
				...configuredWorkloadInput.policy.runtimeAuth,
				...(nativeMetadataGatewayPort !== undefined &&
				configuredWorkloadInput.policy.runtimeAuth
					.nativeMetadataWorkerOrigin === undefined
					? { nativeMetadataWorkerOrigin }
					: {}),
				...(fileExchangeOrigin !== undefined ? { fileExchangeOrigin } : {}),
			};
const certificateReconciliationWrites =
	process.env.PLATFORM_WORKER_CERTIFICATE_RECONCILIATION_WRITES;
if (
	certificateReconciliationWrites !== undefined &&
	certificateReconciliationWrites !== "false" &&
	certificateReconciliationWrites !== "true"
)
	throw new Error("WORKER_CERTIFICATE_RECONCILIATION_CONFIGURATION_INVALID");
const retainedPvcIdentityWrites =
	process.env.PLATFORM_WORKER_RETAINED_PVC_IDENTITY_WRITES;
if (
	retainedPvcIdentityWrites !== undefined &&
	retainedPvcIdentityWrites !== "false" &&
	retainedPvcIdentityWrites !== "true"
)
	throw new Error("WORKER_RETAINED_PVC_IDENTITY_CONFIGURATION_INVALID");
// #4351 (Spec §10.1): the chart-rendered env is the only placement source, so the
// deployment preflight binds exactly what this Worker injects.
let agentWorkloadPlacement: ReturnType<
	typeof agentWorkloadPlacementFromEnvironmentV1
>;
try {
	agentWorkloadPlacement = agentWorkloadPlacementFromEnvironmentV1(
		process.env[agentWorkloadPlacementEnvironmentV1],
		Object.hasOwn(configuredWorkloadInput.policy, "agentWorkloadPlacement"),
	);
} catch {
	throw new Error("WORKER_AGENT_WORKLOAD_PLACEMENT_INVALID");
}
const maintenancePlacement = maintenancePlacementFromEnvironmentV1(
	process.env[maintenancePlacementEnvironmentV1],
	agentWorkloadPlacement,
);
const piSessionPlacement = agentWorkloadPlacementFromEnvironmentV1(
	process.env.AGENT_INFRA_PI_SESSION_ECI_PLACEMENT,
	Object.hasOwn(configuredWorkloadInput.policy, "piSessionPlacement"),
);
const {
	evaluationScoring: configuredEvaluationScoring,
	...configuredWorkload
} = configuredWorkloadInput;
const workloadInput = {
	...configuredWorkload,
	sdkSessionWriteApprovals: await readSdkSessionWriteApprovalsV1(
		"/var/run/agent-infra/deployment/sdk-session-write-approvals.json",
		process.env.AGENT_INFRA_SDK_SESSION_WRITE_APPROVALS_SHA256,
		process.env.AGENT_INFRA_SDK_SESSION_WRITE_PHASE,
	),
	certificateReconciliationWrites: certificateReconciliationWrites === "true",
	retainedPvcIdentityWrites: retainedPvcIdentityWrites === "true",
	policy: {
		...configuredWorkloadInput.policy,
		sigCoreSdkTrialImage: sigCoreSdkTrialImageFromDeployment(
			process.env.AGENT_INFRA_SIG_CORE_SDK_TRIAL_IMAGE,
			process.env.PLATFORM_WORKER_NAMESPACE,
		),
		sigCoreRetainedSdkImage: sigCoreSdkTrialImageFromDeployment(
			process.env.AGENT_INFRA_SIG_CORE_RETAINED_SDK_IMAGE,
			process.env.PLATFORM_WORKER_NAMESPACE,
		),
		...(piSessionPlacement ? { piSessionPlacement } : {}),
		...(agentWorkloadPlacement ? { agentWorkloadPlacement } : {}),
		...(process.env.PLATFORM_WORKER_SKILL_INIT_IMAGE &&
		configuredWorkloadInput.policy.skillDeliveryImage === undefined
			? { skillDeliveryImage: process.env.PLATFORM_WORKER_SKILL_INIT_IMAGE }
			: {}),
		...(runtimeAuth ? { runtimeAuth } : {}),
		...(fileExchangeEgress ? { fileExchangeEgress } : {}),
		...(effectiveWorkerEgress.policy.nativeMetadataWorkerEgress
			? {
					nativeMetadataWorkerEgress:
						effectiveWorkerEgress.policy.nativeMetadataWorkerEgress,
				}
			: {}),
	},
};

// Both the Pod file and Runtime HTTP assertion consume this captured source.
const automaticRegistrationPolicy =
	workloadInput.connectionConsumerRegistration === undefined
		? undefined
		: captureConnectionConsumerRegistrationPolicyV1(
				workloadInput.connectionConsumerRegistration.policy,
			);
// Spec §13.5.7: deployment configuration supplies no per-Agent Consumer or installation.
// Static per-Agent maps are rejected as invalid Connection input: the shared Consumer is
// then not used either, so no Agent falls back to it.
const staticPerAgentConnectionBindings =
	removedConnectionConsumerProfilesByAgent !== undefined ||
	removedConnectionInstallationSuppliesByAgent !== undefined ||
	(typeof configuredConnectionInstallation === "object" &&
		configuredConnectionInstallation !== null &&
		[
			"configurationsByAgent",
			"configurationsByAgentAndPrincipal",
			"principalBindingsByAgentAndPrincipal",
		].some((key) => Object.hasOwn(configuredConnectionInstallation, key)));
// #4199 C2 (Spec §13.5.1): the same gate decision as the API entry, from the same
// projected inputs, so the exception route opens and closes together. When it
// opens, this Worker must carry it (install transport and readback trust) or it
// does not start: an API that accepts installs no Worker drains cannot run.
const manualInstallationEnvironment =
	readConnectionManualInstallationEnvironmentV1(process.env);
const manualExceptionApproval =
	connectionConsistencyExceptionApproval ??
	manualInstallationEnvironment.exceptionApproval;
const manualSystemAccess =
	connectionConsumerProfile !== undefined ||
	connectionConsumerApproval !== undefined
		? undefined
		: readConnectionSystemAccessEnvironmentConfigurationV1(process.env);
const manualInstallation = await decideConnectionManualInstallationDeploymentV1(
	{
		exceptionApproval: manualExceptionApproval,
		clientName:
			connectionManualInstallationClientName ??
			manualInstallationEnvironment.clientName,
		standardInstallationConfigured:
			staticPerAgentConnectionBindings ||
			configuredConnectionInstallation !== undefined,
		// The Worker cannot attest the API's callback credential file; the shared
		// premises decide here. An enabled decision then requires this Worker's own
		// install transport, including the same callback Secret reference for the
		// Host, or the Worker does not start. So whenever the API opens the route
		// this Worker carries it; an API kept dormant only by its callback file
		// accepts no installation for this Worker to drain.
		callbackDelivery: "ready",
		...(manualSystemAccess
			? {
					systemAccess: {
						system: manualSystemAccess.system,
						approval: manualSystemAccess.approval,
					},
				}
			: {}),
		databaseUrl: process.env.PLATFORM_DATABASE_URL ?? "",
	},
);
const manualInstallationBootstrap =
	manualInstallation.status === "enabled"
		? connectionManualInstallationBootstrapV1(
				manualInstallation,
				configuredConnectionInstallBootstrap,
			)
		: undefined;
// #4199 C2 (Spec §13.5.6 工具声明): the approved dynamic publication contract reaches a
// Session Host only through the open gate, and only for an Agent with a verified Owner
// manual association (decided per Session render). An invalid contract projects nothing.
const manualPublicationInput = parseConnectionManualPublicationContractV1(
	process.env[connectionManualPublicationContractEnvironmentV1],
	manualInstallation.status === "enabled"
		? manualInstallation.receipt.publicationContract
		: { ref: "", revision: "" },
);
if (manualInstallation.status === "enabled") {
	if (configuredConnectionInstallWorker === undefined)
		throw new ConnectionManualInstallationWorkerUnavailableErrorV1();
	console.info(
		JSON.stringify({
			service: "platform-worker",
			code: "CONNECTION_MANUAL_INSTALLATION_ENABLED",
			receipt: manualInstallation.receipt,
		}),
	);
	if (manualPublicationInput.status === "invalid")
		console.warn(
			JSON.stringify({
				service: "platform-worker",
				code: "CONNECTION_MANUAL_PUBLICATION_CONTRACT_INVALID",
			}),
		);
} else if (
	process.env[connectionManualPublicationContractEnvironmentV1] !== undefined ||
	manualExceptionApproval !== undefined ||
	connectionManualInstallationClientName !== undefined ||
	configuredConnectionInstallBootstrap !== undefined ||
	configuredConnectionInstallWorker !== undefined
)
	console.warn(
		JSON.stringify({
			service: "platform-worker",
			code: "CONNECTION_MANUAL_INSTALLATION_DORMANT",
			reason: manualInstallation.reason,
		}),
	);
const perAgentConsumerSelection =
	automaticRegistrationPolicy !== undefined ||
	resolveConnectionConsumerBindingsByAgent !== undefined;
const configuredSharedSnapshot = perAgentConsumerSelection
	? undefined
	: createRuntimeConnectionConsumerSnapshotV1(
			connectionConsumerProfile,
			connectionConsumerApproval,
		);
// Static per-Agent keys withhold even a valid shared Consumer (undefined), so only
// Connection closes and business work on Agents without Connection keeps running. An
// invalid configured profile still closes business work (null), as without those keys.
const connectionConsumerSnapshot =
	staticPerAgentConnectionBindings && configuredSharedSnapshot !== null
		? undefined
		: configuredSharedSnapshot;
if (Object.hasOwn(workloadInput.policy, "connectionConsumerSnapshot"))
	throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
if (
	[
		"connectionInstallationOAuthPublication",
		"connectionInstallationOAuthPublicationsByAgent",
	].some((key) => Object.hasOwn(workloadInput.policy, key))
)
	throw new Error("CONNECTION_INSTALLATION_SUPPLY_UNAVAILABLE");
if (Object.hasOwn(workloadInput.policy, "connectionInstallationRevision"))
	throw new Error("CONNECTION_INSTALLATION_SUPPLY_UNAVAILABLE");
const connectionInstallationRevision = staticPerAgentConnectionBindings
	? connectionConsumerSnapshot === null
		? null
		: undefined
	: perAgentConsumerSelection
		? undefined
		: createRuntimeConnectionInstallationRevisionV1(
				connectionInstallationSupply,
				connectionConsumerSnapshot,
			);
let connectionInstallation: ResolvedConnectionInstallation | undefined;
try {
	connectionInstallation = staticPerAgentConnectionBindings
		? undefined
		: resolveConnectionInstallation(configuredConnectionInstallation);
} catch {
	// Invalid installation input must not stop ordinary work or original control.
	connectionInstallation = undefined;
}
const connectionConsumer = connectionConsumerSnapshot
	? JSON.parse(connectionConsumerSnapshot)
	: undefined;

const instanceId = randomUUID();
let prepared: ReturnType<typeof createPrepared> | undefined;
let conversationPrepared:
	| ReturnType<typeof createConversationPrepared>
	| undefined;

/**
 * The startup source guard opened during preparation stays owned here until the prepared
 * deployment is returned; a later preparation failure closes it once and keeps the
 * original error. Other preparation resources keep their existing lifecycle.
 */
async function createPrepared(signal: AbortSignal) {
	const owned: { close?: () => Promise<void> } = {};
	try {
		return await createPreparedOwning(signal, owned);
	} catch (error) {
		try {
			await owned.close?.();
		} catch {
			/* The preparation failure stays the reported error. */
		}
		throw error;
	}
}

async function createPreparedOwning(
	signal: AbortSignal,
	owned: { close?: () => Promise<void> },
) {
	const databaseUrl = process.env.PLATFORM_DATABASE_URL;
	try {
		if (!databaseUrl) throw new Error();
		const parsed = new URL(databaseUrl);
		if (
			!["postgres:", "postgresql:"].includes(parsed.protocol) ||
			!parsed.hostname ||
			parsed.pathname.length < 2
		)
			throw new Error();
	} catch {
		throw new Error("PLATFORM_DATABASE_URL must name a PostgreSQL database");
	}
	let relayKeyDecryptor: ConversationRuntimeOptionsV2["relayKeyDecryptor"];
	if (
		workloadInput.runtimeModelVersion === 4 ||
		configuredEvaluationScoring !== undefined
	) {
		if (!relayKeyDecryptionKeys)
			throw new Error("WORKER_EXECUTION_KEY_CONFIGURATION_INVALID");
		try {
			const { createRelayKeyWorkerDecryptorV1 } = await import(
				"@agent-infra/secret-store/worker"
			);
			relayKeyDecryptor = createRelayKeyWorkerDecryptorV1({
				keys: relayKeyDecryptionKeys,
			});
		} catch {
			throw new Error("WORKER_EXECUTION_KEY_CONFIGURATION_INVALID");
		}
	}
	const conversationRelayKeyDecryptor =
		workloadInput.runtimeModelVersion === 4 ? relayKeyDecryptor : undefined;
	let scoring: Omit<WorkloadScoringOptions, "directory"> | undefined;
	if (configuredEvaluationScoring !== undefined) {
		try {
			const storage = workloadInput.evaluation?.storage;
			if (
				!storage ||
				!relayKeyDecryptor ||
				typeof configuredEvaluationScoring?.catalog?.resolve !== "function" ||
				typeof evaluationPolicy?.data !== "function" ||
				typeof evaluationPolicy.experiment !== "function"
			)
				throw new Error();
			requireEvaluationObjectStorageV1(storage);
			const loadDataPolicy = () => evaluationPolicy.data();
			const loadExperimentPolicy = () => evaluationPolicy.experiment();
			parseEvaluationPolicyV1(await loadDataPolicy());
			parseEvaluationExperimentPolicyV1(await loadExperimentPolicy());
			const { catalog, batchSize, leaseMs, retryDelayMs } =
				configuredEvaluationScoring;
			scoring = {
				storage,
				loadDataPolicy,
				loadExperimentPolicy,
				catalog,
				batchSize,
				leaseMs,
				retryDelayMs,
				decryptor: relayKeyDecryptor,
				issueRelayAuthorization,
			};
		} catch {
			throw new Error("WORKER_EVALUATION_SCORING_CONFIGURATION_INVALID");
		}
	}
	const legacySelectionRequired =
		!automaticRegistrationPolicy &&
		Boolean(
			connectionConsumerSnapshot || resolveConnectionConsumerBindingsByAgent,
		);
	const readLegacySelection = () =>
		readConnectionConsumerSourceSelectionV1(databaseUrl).catch(() => undefined);
	let legacySelection = legacySelectionRequired
		? await readLegacySelection()
		: undefined;
	signal.throwIfAborted();
	let registrationBindingsReadFailed = false;
	const resolvedBindings:
		| Awaited<ReturnType<ConnectionConsumerBindingsResolverV1>>
		| undefined = automaticRegistrationPolicy
		? await resolveRegisteredConnectionConsumerBindingsV1({
				databaseUrl,
				policy: automaticRegistrationPolicy,
				resolve: resolveConnectionConsumerBindingsByAgent,
				signal,
			}).catch(() => {
				signal.throwIfAborted();
				registrationBindingsReadFailed = true;
				return {};
			})
		: legacySelectionRequired &&
				(!legacySelection ||
					(!legacySelection.legacyAgentIds.length &&
						legacySelection.automaticAgentIds.length > 0))
			? {}
			: await resolveConnectionConsumerBindingsByAgent?.(signal);
	if (legacySelectionRequired && resolveConnectionConsumerBindingsByAgent)
		legacySelection = await readLegacySelection();
	signal.throwIfAborted();
	const persistentAutomaticSource =
		legacySelectionRequired &&
		(!legacySelection || legacySelection.automaticAgentIds.length > 0);
	const selectedSharedSnapshot = persistentAutomaticSource
		? undefined
		: connectionConsumerSnapshot;
	const selectedSharedConsumer = persistentAutomaticSource
		? undefined
		: connectionConsumer;
	// The startup selection is a snapshot. An Agent that gains an Owner association or a
	// registration later must not keep receiving that static or shared Consumer: business
	// requests recheck the current persistent source (Spec §13.5.7, no fallback).
	const startupLegacyAgentIds = persistentAutomaticSource
		? new Set(legacySelection?.legacyAgentIds ?? [])
		: undefined;
	const connectionDelivery =
		legacySelectionRequired || automaticRegistrationPolicy
			? openStartupConnectionDeliveryGuardV1({
					databaseUrl,
					...(startupLegacyAgentIds ? { startupLegacyAgentIds } : {}),
				})
			: undefined;
	if (connectionDelivery) owned.close = () => connectionDelivery.close();
	const connectionDeliveryCurrent = async (agentId: string) =>
		legacySelectionRequired && connectionDelivery
			? connectionDelivery.current(agentId)
			: true;
	const connectionUnconfiguredCurrent = async (agentId: string) =>
		automaticRegistrationPolicy !== undefined &&
		!registrationBindingsReadFailed &&
		runtimeConnectionInstallationOAuthPublicationForAgentV1(
			requestedOAuthPublication,
			requestedOAuthPublicationsByAgent,
			agentId,
		) !== true &&
		connectionDelivery !== undefined &&
		(await connectionDelivery.unconfigured(agentId));
	let resolvedProfilesByAgent = resolvedBindings
		? Object.fromEntries(
				Object.entries(resolvedBindings).map(([agentId, binding]) => {
					if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(agentId))
						throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
					return [agentId, binding];
				}),
			)
		: undefined;
	let resolvedInstallationSuppliesByAgent = resolvedBindings
		? Object.fromEntries(
				Object.entries(resolvedBindings).map(([agentId, binding]) => [
					agentId,
					binding.installationSupply,
				]),
			)
		: undefined;
	if (
		resolvedProfilesByAgent !== undefined &&
		resolvedInstallationSuppliesByAgent === undefined
	)
		throw new Error("CONNECTION_INSTALLATION_SUPPLY_UNAVAILABLE");
	for (const agentId of Object.keys(resolvedProfilesByAgent ?? {}))
		if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(agentId))
			throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
	if (persistentAutomaticSource) {
		const profiles = resolvedProfilesByAgent;
		const supplies = resolvedInstallationSuppliesByAgent;
		resolvedProfilesByAgent = Object.fromEntries(
			(legacySelection?.legacyAgentIds ?? []).flatMap((agentId) => {
				const binding =
					profiles === undefined ? connectionConsumer : profiles[agentId];
				return binding ? [[agentId, binding]] : [];
			}),
		);
		resolvedInstallationSuppliesByAgent = Object.fromEntries(
			Object.keys(resolvedProfilesByAgent).map((agentId) => [
				agentId,
				supplies === undefined
					? connectionInstallationSupply
					: supplies[agentId],
			]),
		);
	}
	const resolvedSnapshotsByAgent = resolvedProfilesByAgent
		? Object.fromEntries(
				Object.entries(resolvedProfilesByAgent).map(([agentId, value]) => [
					agentId,
					createRuntimeConnectionConsumerSnapshotV1(
						value.profile,
						value.approval,
						value.oauthClientBinding,
					) ?? null,
				]),
			)
		: undefined;
	const resolvedInstallationRevisionsByAgent = resolvedProfilesByAgent
		? Object.fromEntries(
				Object.entries(resolvedProfilesByAgent).map(([agentId]) => [
					agentId,
					createRuntimeConnectionInstallationRevisionV1(
						resolvedInstallationSuppliesByAgent?.[agentId],
						resolvedSnapshotsByAgent?.[agentId] ?? null,
					) ?? null,
				]),
			)
		: undefined;
	const connectionManualCurrent = async (agentId: string) =>
		automaticRegistrationPolicy !== undefined &&
		!registrationBindingsReadFailed &&
		manualInstallationBootstrap !== undefined &&
		manualPublicationInput.status === "valid" &&
		selectedSharedSnapshot !== null &&
		connectionInstallationRevision !== null &&
		runtimeConnectionUnconfiguredForAgentV1(
			resolvedSnapshotsByAgent,
			resolvedInstallationRevisionsByAgent,
			agentId,
			runtimeConnectionInstallationOAuthPublicationForAgentV1(
				requestedOAuthPublication,
				requestedOAuthPublicationsByAgent,
				agentId,
			),
		) &&
		connectionDelivery !== undefined &&
		(await connectionDelivery.manual(agentId));
	const publicationConfigurations =
		connectionInstallation?.configurationsByAgent !== undefined
			? Object.entries(connectionInstallation.configurationsByAgent).map(
					([agentId, configuration]) => [agentId, [configuration]] as const,
				)
			: connectionInstallation?.configurationsByAgentAndPrincipal !== undefined
				? Object.entries(
						connectionInstallation.configurationsByAgentAndPrincipal,
					).map(([agentId, users]) => [agentId, Object.values(users)] as const)
				: undefined;
	const requestedOAuthPublicationsByAgent =
		publicationConfigurations === undefined
			? undefined
			: Object.fromEntries(
					publicationConfigurations.map(([agentId, configurations]) => [
						agentId,
						connectionInstallation?.publishOAuth === true &&
							configurations.length > 0 &&
							configurations.every(
								(configuration) => configuration.patBinding === undefined,
							),
					]),
				);
	const requestedOAuthPublication =
		connectionInstallation?.publishOAuth === true &&
		connectionInstallation.configuration !== undefined &&
		connectionInstallation.configuration.patBinding === undefined;
	const connectionInstallationOAuthPublicationsByAgent =
		requestedOAuthPublicationsByAgent === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(requestedOAuthPublicationsByAgent).map(
						([agentId, requested]) => [
							agentId,
							requested &&
								typeof resolvedInstallationRevisionsByAgent?.[agentId] ===
									"string",
						],
					),
				);
	const connectionInstallationOAuthPublication =
		requestedOAuthPublication &&
		typeof connectionInstallationRevision === "string";
	const namespace = process.env.PLATFORM_WORKER_NAMESPACE;
	if (
		!namespace ||
		namespace.length > 63 ||
		!/^([a-z0-9])([-a-z0-9]*[a-z0-9])?$/.test(namespace) ||
		namespace !== workloadInput.policy.namespace
	)
		throw new Error(
			"PLATFORM_WORKER_NAMESPACE must match the workload policy namespace",
		);
	if (
		process.env.PLATFORM_WORKER_SKILL_MATERIALIZATION_REQUIRED === "true" &&
		(!skillMaterialization?.delivery ||
			typeof skillMaterialization.store?.captureSyncAttempt !== "function" ||
			typeof skillMaterialization.store?.recordSyncFailure !== "function" ||
			skillMaterialization.delivery.client.namespace !== namespace ||
			skillMaterialization.agentVersion !==
				process.env.AGENT_INFRA_AGENT_VERSION ||
			!skillMaterialization.agentVersion ||
			skillMaterialization.assemblyRoot !==
				process.env.PLATFORM_WORKER_SKILL_ASSEMBLY_ROOT ||
			!workloadInput.policy.skillDeliveryImage ||
			workloadInput.policy.skillDeliveryImage !==
				process.env.PLATFORM_WORKER_SKILL_INIT_IMAGE)
	)
		throw new Error("SKILL_MATERIALIZER_CONFIGURATION_INVALID");
	const skillMaterializer = await resolveDeploymentSkillMaterializerV1({
		databaseUrl,
		signal,
		configured: workloadInput.skillMaterializer,
		factory:
			createSkillMaterializer ??
			createDeploymentSkillHubMaterializerFactoryV1(skillMaterialization),
	});
	if (
		process.env.PLATFORM_WORKER_SKILL_MATERIALIZATION_REQUIRED === "true" &&
		!skillMaterializer
	)
		throw new Error("SKILL_MATERIALIZER_CONFIGURATION_INVALID");
	const productionWorkload = await createProductionWorkloadWorkerOptionsV1(
		{
			...workloadInput,
			serviceToken,
			connectionConsumerRegistration:
				workloadInput.connectionConsumerRegistration,
			...(skillMaterializer ? { skillMaterializer } : {}),
			policy: {
				...workloadInput.policy,
				connectionConsumerSnapshot: selectedSharedSnapshot,
				...(resolvedSnapshotsByAgent
					? { connectionConsumerSnapshotsByAgent: resolvedSnapshotsByAgent }
					: {}),
				...(resolvedInstallationRevisionsByAgent
					? {
							connectionInstallationRevisionsByAgent:
								resolvedInstallationRevisionsByAgent,
						}
					: {}),
				...(connectionInstallationOAuthPublicationsByAgent
					? {
							connectionInstallationOAuthPublicationsByAgent,
						}
					: {}),
				connectionInstallationRevision,
				connectionInstallationOAuthPublication,
			},
			databaseUrl,
			workerId: signing.workerId,
			runtimeProbe: createWorkloadReadinessAuthorizationV1({
				...signing,
				serviceToken,
			}),
		},
		signal,
	);
	// Workload 监测与会话路由共享同一份签名 readiness 记录，排空据此复用（#1889）。
	// custom Session 的 Owner Secret 只从 Platform DB 原始密文解密物化（#3938）。
	const sessionOwnerSecrets = new PostgresSessionOwnerSecretStoreV1({
		databaseUrl: productionWorkload.databaseUrl,
	});
	const maintenanceConsumer = process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE;
	const maintenanceReader = new PostgresAgentConfigurationQueryV1({
		databaseUrl: productionWorkload.databaseUrl,
	});
	const stdio = productionWorkload.paseoStdioCandidate;
	const candidate = stdio ?? productionWorkload.claudePaseoCandidate;
	const candidateInstance = process.env.PLATFORM_WORKER_CANDIDATE_INSTANCE_UID;
	const candidateDirectory = new URL("file:///var/run/agent-infra/deployment/");
	const expectedCandidateTarget =
		process.env.PLATFORM_WORKER_CLAUDE_PASEO_TARGET;
	if (
		stdio &&
		expectedCandidateTarget &&
		expectedCandidateTarget !== stdio.target.agentId
	)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	const [candidateBytes, candidateCredential] = candidate
		? await Promise.all([
				stdio
					? undefined
					: readFile(
							new URL(
								"claude-paseo-candidate-binding.json",
								candidateDirectory,
							),
						).catch(() => undefined),
				readFile(
					new URL(previewCandidateDecisionTokenFile, candidateDirectory),
					"utf8",
				).catch(() => ""),
			])
		: [undefined, ""];
	const bindingSha256 =
		productionWorkload.paseoStdioBindingSha256 ??
		(candidateBytes && previewCandidateSha256(candidateBytes));
	const candidateAdoption =
		candidate &&
		((stdio && !expectedCandidateTarget) ||
			expectedCandidateTarget === candidate.target.agentId) &&
		bindingSha256 &&
		(!stdio || /^[a-f0-9]{64}$/u.test(candidateCredential)) &&
		candidateInstance
			? createWorkerPreviewCandidateAdoptionV1({
					client: productionWorkload.client,
					binding: candidate,
					bindingSha256,
					instance: candidateInstance,
					async readCurrent() {
						const current =
							await maintenanceReader.readStandardTemplateReleaseAuthority({
								agentId: candidate.target.agentId,
								templateId: candidate.target.templateId,
								expiresAtMs: candidate.scope.validUntil,
							});
						return current.outcome === "found" &&
							current.source.imageDigest === candidate.target.imageDigest
							? current
							: undefined;
					},
				})
			: undefined;
	const candidateDecisionApp =
		candidateAdoption && /^[a-f0-9]{64}$/u.test(candidateCredential)
			? createPreviewCandidateDecisionApp(
					candidateAdoption,
					candidateCredential,
				)
			: undefined;
	const holdCandidateDecision: ConversationRuntimeOptionsV2["holdCandidateDecision"] =
		candidate || expectedCandidateTarget
			? async ({ agentId, actorId, principalKind, operation, session }) => {
					if (
						agentId !== (candidate?.target.agentId ?? expectedCandidateTarget)
					)
						return undefined;
					if (stdio && session && !session.paseoStdioCandidate)
						return undefined;
					if (
						session?.paseoStdioCandidate &&
						(!stdio ||
							!isDeepStrictEqual(
								session.paseoStdioCandidate,
								paseoStdioCandidateIdentityV1(stdio),
							))
					)
						throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
					if (
						!candidate ||
						!candidateAdoption ||
						(!(operation === "session.reserve" && principalKind === "worker") &&
							(principalKind !== "user" ||
								!candidate.scope.userIds.includes(actorId)))
					)
						throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
					const owner = candidateAdoption.localOwner(operation);
					const { receipt } = await candidateAdoption.acquire(owner);
					return Object.assign(
						(assertReleaseCurrent?: () => Promise<void>) =>
							candidateAdoption.release(owner, undefined, assertReleaseCurrent),
						{
							assertCurrent() {
								if (receipt.validUntil <= Date.now())
									throw new ConversationRuntimeHostError(
										"RUNTIME_CANDIDATE_RENEWAL_REVOKED",
										true,
										{ notSent: true },
									);
							},
						},
					);
				}
			: undefined;

	const workload = {
		...productionWorkload,
		candidateAdoption,
		candidateDecisionApp,
		holdCandidateDecision,
		supportsRelayIssuer: configuration.relayAuthorizationIssuer?.supports.bind(
			configuration.relayAuthorizationIssuer,
		),
		committedTemplateReleases: await recoverWorkerTemplateReleasesV1(
			maintenanceReader,
			productionWorkload.templateModelBindings,
			productionWorkload.policy.namespace,
		),
		readStandardTemplateReleaseAuthority:
			maintenanceReader.readStandardTemplateReleaseAuthority.bind(
				maintenanceReader,
			),
		readMaintenanceBinding:
			maintenanceReader.readSessionMaintenanceBinding.bind(maintenanceReader),
		...(maintenanceConsumer
			? {
					maintenanceViews: createSessionMaintenanceViews(
						productionWorkload.client,
						{
							namespace: productionWorkload.policy.namespace,
							image: process.env.PLATFORM_MAINTENANCE_IMAGE ?? "",
							storageClass:
								process.env.PLATFORM_MAINTENANCE_STORAGE_CLASS ?? "",
							release: process.env.PLATFORM_MAINTENANCE_RELEASE,
							imagePullSecretName:
								productionWorkload.policy.imagePullSecretName,
							placement: maintenancePlacement,
						},
						maintenanceConsumer,
						maintenanceReader,
					),
				}
			: {}),
		...(automaticTemplatePublications === undefined
			? {}
			: { automaticTemplatePublications }),
		readinessLedger: createWorkloadReadinessLedgerV1(),
		sessionOwnerSecrets,
		// Every Pod delivery of the startup-selected Consumer rechecks the current source.
		...(legacySelectionRequired && connectionDelivery
			? { connectionDeliveryCurrent }
			: {}),
		...(automaticRegistrationPolicy ? { connectionUnconfiguredCurrent } : {}),
		...(automaticRegistrationPolicy ? { connectionManualCurrent } : {}),
	};
	const savedPersonalKeyConfirmation =
		conversationRelayKeyDecryptor && confirmPersonalRelayKeyUsage
			? createSavedPersonalKeyConfirmationV1({
					databaseUrl: workload.databaseUrl,
					decryptor: conversationRelayKeyDecryptor,
					confirmUsage: confirmPersonalRelayKeyUsage,
				})
			: undefined;
	if (savedPersonalKeyConfirmation) {
		const previousClose = owned.close;
		owned.close = async () => {
			await Promise.all([
				savedPersonalKeyConfirmation.close(),
				previousClose?.(),
			]);
		};
	}
	const employeeAuthority =
		oidcEmployees === undefined
			? undefined
			: (await import("./oidc-wecom-identity.js")).openWecomEmployeeIdentity(
					oidcEmployees,
					workload.databaseUrl,
				);
	if (employeeAuthority) {
		const previousClose = owned.close;
		owned.close = async () => {
			await Promise.all([employeeAuthority.close(), previousClose?.()]);
		};
	}
	const directory = employeeAuthority?.directory ?? configuredDirectory;
	if (scoring && typeof directory?.resolveUser !== "function")
		throw new Error("WORKER_EVALUATION_SCORING_CONFIGURATION_INVALID");
	let directoryClosing: Promise<void> | undefined;
	const closeSharedDirectory =
		scoring && employeeAuthority
			? () => (directoryClosing ??= employeeAuthority.close())
			: undefined;
	const wecomDeployment = createWecomDeploymentCoordinatorV1({
		candidateAgentId: expectedCandidateTarget ?? candidate?.target.agentId,
		databaseUrl: workload.databaseUrl,
		configuration: wecom,
		confirmSavedPersonalRelayKey: savedPersonalKeyConfirmation?.confirm,
		employeeAuthority,
		sessionSandboxReserves,
		sdkSessionWriteApprovals: workload.sdkSessionWriteApprovals,
		workspaceCheckpointProfile,
	});
	const executorStartupTimeout =
		process.env.PLATFORM_WORKER_EXECUTOR_DRAIN_STARTUP_TIMEOUT_MS;
	const executorDrainStartupTimeoutMs =
		executorStartupTimeout === undefined
			? undefined
			: Number(executorStartupTimeout);
	if (
		executorDrainStartupTimeoutMs !== undefined &&
		(!Number.isSafeInteger(executorDrainStartupTimeoutMs) ||
			executorDrainStartupTimeoutMs < 1_000 ||
			executorDrainStartupTimeoutMs > 900_000)
	)
		throw new Error("WORKER_EXECUTOR_DRAIN_STARTUP_TIMEOUT_INVALID");
	const resolveRuntimeHost =
		conversationDeployment.createProductionConversationRuntimeResolverV2({
			workload: { ...workload, workerId: signing.workerId },
			signing,
			serviceToken,
			executorDrainStartupTimeoutMs,
			// #4199: route the same install receiver the Session receiver renders.
			...(manualInstallationBootstrap
				? { connectionInstallBootstrap: manualInstallationBootstrap }
				: {}),
			connectionConsumerProfile: selectedSharedConsumer?.profile,
			connectionConsumerApproval: selectedSharedConsumer?.approval,
			...(resolvedProfilesByAgent
				? { connectionConsumerProfilesByAgent: resolvedProfilesByAgent }
				: {}),
		});
	let installationStore:
		| import("@agent-infra/platform-store").PostgresConnectionInstallationAuthorizationTransactionV1
		| undefined;
	let authorizedInstallation: ConversationRuntimeOptionsV2["connectionInstallation"];
	const perAgentInstallation =
		connectionInstallation?.configurationsByAgent !== undefined ||
		connectionInstallation?.configurationsByAgentAndPrincipal !== undefined;
	if (
		connectionInstallation &&
		(!perAgentInstallation || resolvedProfilesByAgent !== undefined)
	) {
		const additionalAuthorize = connectionInstallation.authorize;
		let authorize = automaticRegistrationPolicy
			? undefined
			: additionalAuthorize;
		if (connectionConsumer || perAgentInstallation) {
			const { PostgresConnectionInstallationAuthorizationTransactionV1 } =
				await import("@agent-infra/platform-store");
			const bindingFor = (
				agentId: string,
				configuration: import("@agent-infra/contracts/runtime").RuntimeOAuthConfigurationV1,
			) => ({
				configuration,
				profile: resolvedProfilesByAgent?.[agentId]?.profile,
				approval: resolvedProfilesByAgent?.[agentId]?.approval,
			});
			try {
				installationStore =
					new PostgresConnectionInstallationAuthorizationTransactionV1({
						databaseUrl: workload.databaseUrl,
						directory,
						connectionConsumerRegistration: automaticRegistrationPolicy,
						...(connectionInstallation.configurationsByAgentAndPrincipal !==
						undefined
							? {
									bindingsByAgentAndPrincipal: Object.fromEntries(
										Object.entries(
											connectionInstallation.configurationsByAgentAndPrincipal,
										).map(([agentId, users]) => [
											agentId,
											Object.fromEntries(
												Object.entries(users).map(([userId, configuration]) => [
													userId,
													bindingFor(agentId, configuration),
												]),
											),
										]),
									),
								}
							: connectionInstallation.configurationsByAgent !== undefined
								? {
										bindingsByAgent: Object.fromEntries(
											Object.entries(
												connectionInstallation.configurationsByAgent,
											).map(([agentId, configuration]) => [
												agentId,
												bindingFor(agentId, configuration),
											]),
										),
									}
								: {
										configuration: connectionInstallation.configuration,
										profile: connectionConsumer?.profile,
										approval: connectionConsumer?.approval,
									}),
					});
			} catch {
				installationStore = undefined;
				if (perAgentInstallation) authorize = undefined;
			}
			if (installationStore) {
				const { createConnectionInstallationAuthorizationV1 } = await import(
					"@agent-infra/platform-core"
				);
				const authorizeCurrent = createConnectionInstallationAuthorizationV1({
					store: installationStore,
				}).authorize;
				authorize = bindCurrentConnectionInstallationAuthorizationV1({
					current: authorizeCurrent,
					additional: additionalAuthorize,
					bindPrincipal: connectionInstallation.bindPrincipal,
				});
			}
		}
		authorizedInstallation = {
			configuration: connectionInstallation.configuration,
			configurationsByAgent: connectionInstallation.configurationsByAgent,
			configurationsByAgentAndPrincipal:
				connectionInstallation.configurationsByAgentAndPrincipal,
			authorize: authorize ?? (async () => null),
			...(installationStore ? { commandStore: installationStore } : {}),
		};
	}
	const manualWorker =
		manualInstallation.status === "enabled" && manualInstallationBootstrap
			? await assembleConnectionManualInstallationWorkerV1({
					decision: manualInstallation,
					bootstrap: manualInstallationBootstrap,
					worker: configuredConnectionInstallWorker,
					databaseUrl: workload.databaseUrl,
					directory,
					namespace: workload.policy.namespace,
					signing,
					serviceToken,
					attemptOwner: instanceId,
				})
			: undefined;
	if (manualWorker)
		authorizedInstallation = {
			...(authorizedInstallation ?? { authorize: async () => null }),
			manual: manualWorker.manual,
		};
	const manualAssociations =
		manualWorker && manualPublicationInput.status === "valid"
			? new PostgresConnectionManualAssociationReaderV1({
					databaseUrl: workload.databaseUrl,
				})
			: undefined;
	const connectionManualPublication: ConnectionManualPublicationV1 | undefined =
		manualAssociations && manualPublicationInput.status === "valid"
			? {
					contract: manualPublicationInput.contract,
					associated: (agentId) => manualAssociations.associated(agentId),
				}
			: undefined;
	const evaluationAuthority = evaluationPolicy
		? new PostgresEvaluationTaskAuthorityV1({
				databaseUrl: workload.databaseUrl,
				loadPolicy: evaluationPolicy,
				directory,
			})
		: undefined;
	const checkpoints = new PostgresWorkspaceCheckpointStoreV1(
		workload.databaseUrl,
	);
	const retention = configuration.sessionWorkspaceRetention;
	if (
		retention &&
		(!Number.isSafeInteger(retention.archiveAfterDays) ||
			!Number.isSafeInteger(retention.finalDeleteAfterDays) ||
			retention.archiveAfterDays < 1 ||
			retention.archiveAfterDays >= retention.finalDeleteAfterDays)
	)
		throw new Error("WORKSPACE_RETENTION_POLICY_INVALID");
	const workspaceRetention =
		retention &&
		((signal: AbortSignal) =>
			startSessionWorkspaceRetention({
				databaseUrl: workload.databaseUrl,
				client: workload.client,
				policy: {
					namespace: workload.policy.namespace,
					minimumStoppedMs: retention.finalDeleteAfterDays * 86_400_000,
					retainedAgentIds: retention.retainedAgentIds,
					retainedSessionIds: retention.retainedSessionIds,
					retainedSandboxIds: retention.retainedSandboxIds,
				},
				...(workspaceCheckpointProfile && {
					archive: {
						profile: workspaceCheckpointProfile,
						policy: workload.policy,
						serviceToken,
						minimumStoppedMs: retention.archiveAfterDays * 86_400_000,
					},
				}),
				signal,
			}));
	return {
		confirmSavedPersonalRelayKey: savedPersonalKeyConfirmation?.confirm,
		closeSharedDirectory,
		// Database lease ownership is per process; Runtime service identity is deployment-bound.
		workload: {
			...workload,
			workerId: instanceId,
			...(scoring ? { evaluationScoring: { ...scoring, directory } } : {}),
		},
		reservePreparation: {
			executorIdentityIssuer: signing.privateKey,
			executorDrainStartupTimeoutMs,
			// #4199 C2: reserves carry the same empty install receiver as cold Sessions
			// (Spec §13.5.6); never the publication contract, since Agents that could
			// declare it are not reserve-eligible.
			...(manualInstallationBootstrap
				? { connectionInstallBootstrap: manualInstallationBootstrap }
				: {}),
		},
		conversation: {
			holdCandidateDecision,
			databaseUrl: workload.databaseUrl,
			...(process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID && {
				ordinaryNamespaceUid:
					process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID,
				async readOrdinaryRevision() {
					const deployment = await workload.client.read(
						"Deployment",
						"agent-infra-worker",
					);
					const raw =
						deployment?.metadata?.annotations?.[
							"agent-infra.agora.io/ordinary-readback-installation"
						];
					if (!raw || deployment?.metadata?.deletionTimestamp) return null;
					const binding = JSON.parse(raw);
					return binding.namespaceUid ===
						process.env.AGENT_INFRA_ORDINARY_READBACK_NAMESPACE_UID &&
						binding.sourceSha ===
							process.env.AGENT_INFRA_ORDINARY_READBACK_SOURCE_SHA &&
						Number.isSafeInteger(binding.revision) &&
						binding.revision > 0
						? (binding.revision as number)
						: null;
				},
				readNetworkMount: () => {
					const { runtimeAuth: _runtimeAuth, ...egress } = workload.policy;
					return observeAssembledWorkerNetworkMount(
						new URL(import.meta.url),
						process.env.AGENT_INFRA_ORDINARY_READBACK_SOURCE_SHA ?? "",
						Number(process.env.AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION),
						{
							workerSelector: workload.policy.workerSelector,
							routeNamespace: workload.policy.routeNamespace,
							routeSelector: workload.policy.routeSelector,
							platformApiSelector: workload.policy.platformApiSelector,
							workspaceSnapshotProjection:
								typeof workload.workspaceSnapshotResolver?.project ===
								"function",
							egress,
						},
					);
				},
				ordinaryCapacitySha256: ordinaryWorkerCapacitySha256V1(
					workload.policy,
					workload.executionCapacityProfiles ?? [],
					createHash("sha256")
						.update(
							readFileSync(new URL("./configuration.mjs", import.meta.url)),
						)
						.digest("hex"),
				),
			}),
			externalServiceDecryptor: workload.decryptor,
			maximumWaitingTasksPerAgent: (
				wecom as { maximumWaitingTasksPerAgent?: number } | undefined
			)?.maximumWaitingTasksPerAgent,
			workerId: instanceId,
			signing,
			sessionRecoveryConfigurationSha256:
				sessionRecoveryEffectiveConfigurationSha256V1({
					component: "platform-worker",
					selectedResourceHash: workloadResourceConfigurationHashV1(
						workload.policy,
					),
					agentCompute:
						workload.policy.agentWorkloadPlacement?.compute ?? "eci",
					profiles: workload.executionCapacityProfiles ?? [],
					templateBindings: workload.templateModelBindings ?? [],
					reserveSha256: sessionSandboxReserves
						? sessionSandboxReserveDigestV1(sessionSandboxReserves)
						: null,
				}),
			sessionRecoveryConversationAdmissions:
				sessionRecoveryConversationAdmissionsV1(workload),
			sessionRecoveryScopedConfigurationSha256:
				sessionRecoveryScopedWriterConfigurationSha256V1(
					new Map(
						[
							...new Set([
								...workload.committedTemplateReleases.keys(),
								...(workload.singleAgentTemplateRelease
									? [workload.singleAgentTemplateRelease.target.agentId]
									: []),
							]),
						].map((agentId) => [
							agentId,
							workerTemplateBindingsForAgentV1(workload, agentId),
						]),
					),
				),
			directory,
			archiveUserDirectory:
				employeeAuthority?.archiveUserDirectory ??
				configuredArchiveUserDirectory,
			...(authorizedInstallation
				? { connectionInstallation: authorizedInstallation }
				: {}),
			closeDeployment: async () => {
				await savedPersonalKeyConfirmation?.close();
				if (!closeSharedDirectory) await employeeAuthority?.close();
				await connectionDelivery?.close();
				await installationStore?.close();
				await manualWorker?.close();
				await manualAssociations?.close();
				await evaluationAuthority?.close();
				await maintenanceReader?.close();
				await sessionOwnerSecrets.close();
				await checkpoints.close();
			},
			relayKeyDecryptor: conversationRelayKeyDecryptor,
			evaluationPolicy,
			channelAuthorizationCurrent: (
				record: Parameters<
					NonNullable<
						ConversationRuntimeOptionsV2["channelAuthorizationCurrent"]
					>
				>[0],
				signal: AbortSignal,
			) =>
				record.boundary.channelId === "eval"
					? (evaluationAuthority?.current(record.boundary) ??
						Promise.resolve(false))
					: wecomDeployment.channelAuthorizationCurrent(record, signal),
			sandboxPolicy: createSessionSandboxWorkerPolicyV1(workload),
			workspaceRetention,
			isCoreSandboxPodReplaced: (
				binding: import("@agent-infra/platform-store").CoreSandboxPodProbeV1,
			) =>
				conversationDeployment.isCoreSandboxPodReplacedV1(
					workload.client,
					binding,
				),
			receiveSandbox:
				conversationDeployment.createProductionSessionSandboxReceiverV1(
					{
						...workload,
						workerId: signing.workerId,
					},
					{
						serviceToken,
						checkpoints,
						checkpointSigning: signing,
						oauthProvisioning: configuredConnectionOAuthProvisioning,
						...(manualInstallationBootstrap
							? { connectionInstallBootstrap: manualInstallationBootstrap }
							: {}),
						...(connectionManualPublication
							? { connectionManualPublication }
							: {}),
						executorDrainStartupTimeoutMs,
						executorIdentityIssuer: signing.privateKey,
					},
				),
			resolveRuntimeHost: async (
				request: Parameters<typeof resolveRuntimeHost>[0],
			) => {
				if (
					connectionConsumerSnapshot === null &&
					request.purpose !== "control"
				)
					throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
				if (
					connectionInstallationRevision === null &&
					request.purpose !== "control"
				)
					throw new Error("CONNECTION_INSTALLATION_SUPPLY_UNAVAILABLE");
				if (request.purpose !== "control") {
					let current: boolean;
					try {
						current = await connectionDeliveryCurrent(request.agentId);
					} catch {
						throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
					}
					if (!current)
						throw new Error("CONNECTION_CONSUMER_PROFILE_UNAVAILABLE");
				}
				return resolveRuntimeHost(request);
			},
			fetch: workload.fetch,
		},
		wecom: wecomDeployment,
	};
}

let sharedRecoveryDispatchStore:
	| ReturnType<typeof openPostgresConversationDispatchStoreV1>
	| undefined;
let readRecoveryReserveState:
	| (() => import("@agent-infra/platform-core").SessionRecoveryReserveWriterStateV1)
	| undefined;

async function createConversationPrepared(signal: AbortSignal) {
	const deployment = await prepare(signal);
	signal.throwIfAborted();
	const base = deployment.conversation;
	sharedRecoveryDispatchStore ??= openPostgresConversationDispatchStoreV1({
		databaseUrl: base.databaseUrl,
		archiveReadinessVersion: 2,
		userDirectory: base.directory,
		archiveUserDirectory: base.archiveUserDirectory,
		evaluationPolicy: base.evaluationPolicy,
		sandboxPolicy: base.sandboxPolicy,
		maximumWaitingTasksPerAgent: base.maximumWaitingTasksPerAgent,
	});
	const conversation = {
		...base,
		dispatchStore: sharedRecoveryDispatchStore,
		readSessionRecoveryReserveState: () => readRecoveryReserveState?.(),
	};
	if (workloadInput.runtimeModelVersion !== 4) return conversation;
	let accepted:
		| InstanceType<
				typeof import("@agent-infra/platform-store")["PostgresConversationExecutionTransactionV1"]
		  >
		| undefined;
	let ciphertext:
		| InstanceType<
				typeof import("@agent-infra/platform-store")["PostgresRelayKeyVersionStoreV1"]
		  >
		| undefined;
	try {
		const {
			PostgresConversationExecutionTransactionV1,
			PostgresRelayKeyVersionStoreV1,
		} = await import("@agent-infra/platform-store");
		accepted = new PostgresConversationExecutionTransactionV1({
			databaseUrl: deployment.conversation.databaseUrl,
		});
		ciphertext = new PostgresRelayKeyVersionStoreV1({
			databaseUrl: deployment.conversation.databaseUrl,
		});
		const acceptedStore = accepted;
		const ciphertextStore = ciphertext;
		let closing: Promise<void> | undefined;
		return {
			...conversation,
			executionKeys: {
				readAcceptedExecution: (
					request: Parameters<typeof acceptedStore.readAcceptedExecution>[0],
				) => acceptedStore.readAcceptedExecution(request),
				readAcceptedExecutionV6: (
					request: Parameters<typeof acceptedStore.readAcceptedExecutionV6>[0],
				) => acceptedStore.readAcceptedExecutionV6(request),
				readCiphertext: (
					binding: Parameters<typeof ciphertextStore.read>[0],
					executionId?: string,
				) =>
					executionId
						? ciphertextStore.readForExecution(
								binding,
								executionId,
								issueRelayAuthorization,
							)
						: ciphertextStore.read(binding),
			},
			closeDeployment() {
				closing ??= Promise.allSettled([
					Promise.resolve().then(() =>
						deployment.conversation.closeDeployment(),
					),
					Promise.resolve().then(() => acceptedStore.close()),
					Promise.resolve().then(() => ciphertextStore.close()),
				]).then((results) => {
					if (results.some((result) => result.status === "rejected"))
						throw new Error("WORKER_EXECUTION_KEY_CLEANUP_UNAVAILABLE");
				});
				return closing;
			},
		};
	} catch {
		await Promise.allSettled([
			Promise.resolve().then(() => accepted?.close()),
			Promise.resolve().then(() => ciphertext?.close()),
		]);
		throw new Error("WORKER_EXECUTION_KEY_CONFIGURATION_INVALID");
	}
}

function prepare(signal: AbortSignal) {
	prepared ??= createPrepared(signal);
	return prepared;
}

/** Shared authority remains available until the process has drained every Worker. */
export async function closePlatformWorkerSharedDeploymentV1() {
	const deployment = await prepared?.catch(() => undefined);
	await Promise.all([
		deployment?.closeSharedDirectory?.(),
		sharedRecoveryDispatchStore?.close(),
	]);
}

/** Production reserve loop uses the same admitted workload inputs and keyless projection contract. */
export async function createPlatformSessionReserveWorkerOptionsV1(
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	if (sessionSandboxReserves === undefined) return undefined;
	const { createSessionSandboxReserveAdapterV1 } = await import(
		"./session-reserve-adapter.js"
	);
	const deployment = await prepare(signal);
	signal.throwIfAborted();
	if (sessionSandboxReserves.namespace !== deployment.workload.policy.namespace)
		throw new Error("SESSION_RESERVE_DEPLOYMENT_CONFIGURATION_INVALID");
	const conversation = await createPlatformConversationWorkerOptionsV2(signal);
	return {
		workerId: conversation.workerId,
		connectRecoveryState: (
			read: () => import("@agent-infra/platform-core").SessionRecoveryReserveWriterStateV1,
		) => {
			readRecoveryReserveState = read;
		},
		store: conversation.dispatchStore.openSessionReserveStore({
			databaseUrl: deployment.workload.databaseUrl,
			configuration: sessionSandboxReserves,
			workspaceCheckpointProfile,
		}),
		databaseUrl: deployment.workload.databaseUrl,
		configuration: sessionSandboxReserves,
		workspaceCheckpointProfile,
		// B3b only prepares a separately testable adapter. Production retains A's Codex rejection;
		// enabling its factory requires Host evidence and the separately gated adoption step.
		adapter: createSessionSandboxReserveAdapterV1({
			workload: deployment.workload,
			serviceToken,
			...deployment.reservePreparation,
		}),
		signal,
	};
}

export async function createPlatformWorkloadWorkerOptionsV1(
	signal: AbortSignal,
) {
	return (await prepare(signal)).workload;
}

/** The protected deployment writer executes this read within the installed replacement Worker. */
export async function verifyClaudePaseoWithdrawalV1(
	targetInput: unknown,
	scope: { sha256: string; validUntil: number },
	expectedHostSet: string | undefined,
	signal: AbortSignal,
) {
	const { sha256: scopeSha256, validUntil } = scope;
	const target = ClaudePaseoCandidateTargetV1Schema.parse(targetInput);
	const { workload } = await prepare(signal);
	if (
		workload.policy.namespace !== `agent-infra-preview-${target.slot}` ||
		workload.claudePaseoCandidate ||
		!Number.isSafeInteger(validUntil) ||
		validUntil < 1 ||
		!/^[a-f0-9]{64}$/u.test(scopeSha256)
	)
		throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
	const read = () =>
		readClaudePaseoWithdrawalSessionsV1({
			databaseUrl: workload.databaseUrl,
			agentId: target.agentId,
			namespace: workload.policy.namespace,
			imageDigest: target.imageDigest,
			scope: { sha256: scopeSha256, validUntil },
		});
	const originals = await read();
	const identity = originals.map(({ state, registeredRuntime }) => ({
		sandbox: state.sandbox,
		resourceFence: state.resourceFence,
		workloadRevision: state.policy?.workloadRevision,
		registeredRuntime,
	}));
	const sha256 = createHash("sha256")
		.update(JSON.stringify(identity))
		.digest("hex");
	if (expectedHostSet === undefined)
		return { sha256, checked: originals.length };
	if (sha256 !== expectedHostSet)
		throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
	const resolve =
		conversationDeployment.createProductionConversationRuntimeResolverV2({
			workload,
			signing,
			serviceToken,
			withdrawalValidUntil: validUntil,
			...(manualInstallationBootstrap
				? { connectionInstallBootstrap: manualInstallationBootstrap }
				: {}),
		});
	for (const { state, registeredRuntime } of originals) {
		signal.throwIfAborted();
		const sandbox = state.sandbox;
		await resolve({
			agentId: sandbox.agentId,
			conversationId: sandbox.sessionId,
			principal: sandbox.principal,
			sessionGeneration: sandbox.generation,
			signal,
			purpose: "control",
			command: "session.status",
			workload: null,
			sandboxResource: state,
			registeredRuntime,
			...(state.controlSource ? { archiveRecovery: true as const } : {}),
		});
	}
	if (JSON.stringify(originals) !== JSON.stringify(await read()))
		throw new Error("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
	return { sha256, checked: originals.length };
}

/** Called inside the installed replacement Worker by the protected deployment writer. */
export async function verifyPaseoStdioWithdrawalV1(
	targetInput: unknown,
	scope: { sha256: string; validUntil: number },
	expectedHostSet: string | undefined,
	signal: AbortSignal,
) {
	const { workload } = await prepare(signal);
	return verifyPaseoStdioWithdrawalHostsV1({
		targetInput,
		scope,
		expectedHostSet,
		signal,
		workload,
		signing,
		serviceToken,
		connectionInstallBootstrap: manualInstallationBootstrap,
		readOriginals: (original) =>
			readPaseoStdioWithdrawalSessionsV1({
				...original,
				databaseUrl: workload.databaseUrl,
			}),
	});
}

export async function createPlatformConversationWorkerOptionsV2(
	signal: AbortSignal,
) {
	conversationPrepared ??= createConversationPrepared(signal);
	const options = await conversationPrepared;
	const recoveryBudgetMs = runtimeRecoveryBudgetMs(
		process.env.PLATFORM_WORKER_RUNTIME_RECOVERY_BUDGET_MS,
	);
	return recoveryBudgetMs === undefined
		? options
		: { ...options, recoveryBudgetMs };
}

export async function createPlatformWecomWorkerInstanceV1(signal: AbortSignal) {
	return (await prepare(signal)).wecom.start(signal);
}

export async function createPlatformNativeMetadataGatewayOptionsV1(
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	if (!nativeMetadataGateway) return undefined;
	let candidateApp: Awaited<
		ReturnType<typeof prepare>
	>["workload"]["candidateDecisionApp"];
	let pageDirectory: ConversationRuntimeOptionsV2["directory"] | undefined;
	let defaultRuntimeTarget:
		| Parameters<
				typeof createPlatformNativeMetadataGatewayAssemblyV1
		  >[0]["defaultRuntimeTarget"]
		| undefined;
	if (process.env.PLATFORM_DATABASE_URL) {
		const deployment = await prepare(signal);
		pageDirectory = deployment.conversation.directory;
		candidateApp = deployment.workload.candidateDecisionApp;
		defaultRuntimeTarget = {
			workload: deployment.workload,
			resolveConversationRuntimeHost:
				conversationDeployment.createProductionConversationRuntimeResolverV2({
					workload: deployment.workload,
					signing,
					serviceToken,
					...(manualInstallationBootstrap
						? { connectionInstallBootstrap: manualInstallationBootstrap }
						: {}),
					connectionConsumerProfile: connectionConsumer?.profile,
					connectionConsumerApproval: connectionConsumer?.approval,
				}),
		};
	}
	const gateway = createPlatformNativeMetadataGatewayAssemblyV1({
		serviceToken,
		namespace: process.env.PLATFORM_WORKER_NAMESPACE,
		signing,
		...(pageDirectory
			? { browserPage: { directory: pageDirectory, signing } }
			: {}),
		...(defaultRuntimeTarget ? { defaultRuntimeTarget } : {}),
		...(process.env.PLATFORM_DATABASE_URL
			? { databaseUrl: process.env.PLATFORM_DATABASE_URL }
			: {}),
		ports:
			!nativeMetadataGateway.current &&
			nativeMetadataGateway.platformApiCurrent &&
			process.env.PLATFORM_WORKER_NATIVE_METADATA_API_REPLICA_ROUTING === "true"
				? {
						...nativeMetadataGateway,
						platformApiCurrent: {
							...nativeMetadataGateway.platformApiCurrent,
							replicas: createWorkerKubernetesClientV1(
								configuredWorkloadInput.policy.namespace,
							),
						},
					}
				: nativeMetadataGateway,
	});
	if (!gateway || !candidateApp) return gateway;
	const app = candidateApp;
	return {
		...gateway,
		app: {
			fetch: (request: Request) =>
				new URL(request.url).pathname === previewCandidateDecisionPath
					? app.fetch(request)
					: gateway.app.fetch(request),
		},
	};
}

export async function createPlatformRuntimeModelDirectoryOptionsV1(
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	if (!modelDirectory) return undefined;
	let close: (() => Promise<void>) | undefined;
	try {
		let resolveRuntimeHost = modelDirectory.resolveRuntimeHost;
		if (!resolveRuntimeHost) {
			const databaseUrl = process.env.PLATFORM_DATABASE_URL;
			if (!databaseUrl) throw new Error("PLATFORM_DATABASE_URL is unavailable");
			const { openPostgresWorkloadStateReaderV1 } = await import(
				"@agent-infra/platform-store"
			);
			const stateReader = openPostgresWorkloadStateReaderV1({ databaseUrl });
			close = stateReader.close;
			const prepared = await prepare(signal);
			const conversationResolver =
				conversationDeployment.createProductionConversationRuntimeResolverV2({
					workload: prepared.workload,
					signing,
					serviceToken,
					...(manualInstallationBootstrap
						? { connectionInstallBootstrap: manualInstallationBootstrap }
						: {}),
					connectionConsumerProfile: connectionConsumer?.profile,
					connectionConsumerApproval: connectionConsumer?.approval,
				});
			resolveRuntimeHost = createPlatformRuntimeModelDirectoryResolverV1({
				readWorkloadState: stateReader.readCurrentState,
				resolveConversationRuntimeHost: conversationResolver,
			});
		}
		const gateway = createPlatformRuntimeModelDirectoryGatewayV1({
			serviceToken,
			ports: createPlatformRuntimeModelDirectoryPortsV1({
				...modelDirectory,
				resolveRuntimeHost,
				signing,
			}),
		});
		return close ? { ...gateway, close } : gateway;
	} catch (error) {
		await close?.().catch(() => undefined);
		throw error;
	}
}

export async function createPlatformSavedKeyCandidatesOptionsV1(
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	if (savedKeyCandidates) return savedKeyCandidates;
	if (!savedKeyCandidatesPolicy) return undefined;
	const deployment = await prepare(signal);
	const decryptor = deployment.conversation.relayKeyDecryptor;
	if (!decryptor) throw new Error("WORKER_EXECUTION_KEY_CONFIGURATION_INVALID");
	const reader = createProductionSavedKeyCandidatesReaderV1({
		...savedKeyCandidatesPolicy,
		databaseUrl: deployment.conversation.databaseUrl,
		decryptor,
		modelCatalog: {
			revision: savedKeyCandidatesPolicy.catalogRevision,
			load: (loadSignal) => workloadInput.modelCatalog.load(loadSignal),
		},
		templateBindings: deployment.workload.templateModelBindings,
		...(deployment.workload.singleAgentTemplateRelease ||
		deployment.workload.committedTemplateReleases.size
			? {
					templateBindingsForAgent: (agentId: string) =>
						workerTemplateBindingsForAgentV1(deployment.workload, agentId),
				}
			: {}),
	});
	return {
		app: createWorkerSavedKeyCandidatesApp({
			serviceToken,
			reader,
			confirmSavedPersonalRelayKey: deployment.confirmSavedPersonalRelayKey,
		}),
		...(savedKeyCandidatesPolicy.port === undefined
			? {}
			: { port: savedKeyCandidatesPolicy.port }),
		...(savedKeyCandidatesPolicy.hostname === undefined
			? {}
			: { hostname: savedKeyCandidatesPolicy.hostname }),
		close: reader.close,
	};
}

/**
 * Read-only Session image receipt with the same policy, template bindings,
 * snapshot resolver, service token and OAuth provisioning as this module's
 * Session receiver. It does not prepare adapters, claim, apply or sign; the
 * Store is read in a database-enforced read-only transaction.
 */
export async function readPlatformSessionDemandImagesV1(request: unknown) {
	const { readWorkerSessionDemandImagesV1 } = await import(
		"./worker-session-demand-images.js"
	);
	return readWorkerSessionDemandImagesV1(
		{
			namespace: process.env.PLATFORM_WORKER_NAMESPACE,
			workerId: signing?.workerId,
			workload: {
				policy: workloadInput.policy,
				templateModelBindings: workloadInput.templateModelBindings,
				singleAgentTemplateRelease: workloadInput.singleAgentTemplateRelease,
				workspaceSnapshotResolver: workloadInput.workspaceSnapshotResolver,
			},
			serviceToken,
			oauthProvisioning: configuredConnectionOAuthProvisioning,
			...(manualInstallationBootstrap
				? { connectionInstallBootstrap: manualInstallationBootstrap }
				: {}),
			configurationModule: new URL("./configuration.mjs", import.meta.url),
			// The same mounted reserve file field the reserve deployment readback reports.
			configurationSourceSha: (
				configuredSessionSandboxReservesFromFile as
					| (SessionSandboxReserveConfigurationV1 & { sourceSha?: string })
					| undefined
			)?.sourceSha,
		},
		request,
		process.env.PLATFORM_DATABASE_URL,
	);
}

/**
 * Read-only predicted Agent Workload image receipt for one pending normal
 * `upgrade_custom_image` proposal, with the same policy, snapshot resolver,
 * Registry configuration and admission references as this module's Workload
 * reconciler. It does not prepare adapters, claim, apply, sign or materialize;
 * the Store is read in database-enforced read-only sessions.
 */
export async function readPlatformAgentWorkloadDemandImagesV1(
	request: unknown,
) {
	const [{ readWorkerAgentWorkloadDemandImagesV1 }, registryModule] =
		await Promise.all([
			import("./worker-agent-workload-demand-images.js"),
			import("@agent-infra/image-registry"),
		]);
	return readWorkerAgentWorkloadDemandImagesV1(
		{
			namespace: process.env.PLATFORM_WORKER_NAMESPACE,
			workerId: signing?.workerId,
			workload: {
				policy: workloadInput.policy,
				workspaceSnapshotResolver: workloadInput.workspaceSnapshotResolver,
				admissionPolicyRef: workloadInput.admissionPolicyRef,
				registrySubjectRef: workloadInput.registrySubjectRef,
			},
			registry: () =>
				registryModule.createOciImageRegistryAdapterV1(workloadInput.registry),
			configurationModule: new URL("./configuration.mjs", import.meta.url),
			// The same mounted reserve file field the Session image receipt binds.
			...(hostnameRouteConfigurationSource !== undefined
				? {
						hostnameRouteConfigurationHash:
							hostnameRouteConfigurationSource.sha256,
					}
				: {}),
			configurationSourceSha: (
				configuredSessionSandboxReservesFromFile as
					| (SessionSandboxReserveConfigurationV1 & { sourceSha?: string })
					| undefined
			)?.sourceSha,
		},
		request,
		process.env.PLATFORM_DATABASE_URL,
	);
}

export async function createMaintenanceTerminalOptions() {
	const namespace = process.env.PLATFORM_WORKER_NAMESPACE;
	const image = process.env.PLATFORM_MAINTENANCE_IMAGE;
	const storageClass = process.env.PLATFORM_MAINTENANCE_STORAGE_CLASS;
	if (
		!namespace ||
		namespace !== workloadInput.policy.namespace ||
		!image ||
		!storageClass
	)
		throw new Error("Invalid maintenance deployment");
	const databaseUrl = process.env.PLATFORM_DATABASE_URL ?? "";
	const reader = new PostgresAgentConfigurationQueryV1({ databaseUrl });
	const employees = oidcEmployees
		? (await import("./oidc-wecom-identity.js")).openWecomEmployeeIdentity(
				oidcEmployees,
				databaseUrl,
			)
		: undefined;
	const directory = employees?.directory ?? configuredDirectory;
	const consumer = process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE ?? "";
	async function current(id: string, activate = false) {
		const binding = await reader.readMaintenanceWorkerBinding(id);
		if (
			!binding ||
			!(await reader.supportsMaintenanceConsumer(binding.agentId, consumer))
		)
			return false;
		const user = await resolveCurrentTaskUserV1(directory, binding.actorId);
		if (user?.accountStatus !== "active") return false;
		return (
			!activate || (await reader.activateMaintenanceDirectory(binding)) === id
		);
	}
	return {
		serviceToken: readFileSync(
			process.env.PLATFORM_MAINTENANCE_TOKEN_FILE ?? "",
			"utf8",
		).trim(),
		...createMaintenancePty(
			{
				namespace,
				image,
				storageClass,
				placement: maintenancePlacement,
				maintenanceAcsNetworkEvidence:
					configuration.maintenanceAcsNetworkEvidence,
				idleMs: workloadInput.idleSandboxReclaimAfterMs,
				release: process.env.PLATFORM_MAINTENANCE_RELEASE,
				imagePullSecretName: workloadInput.policy.imagePullSecretName,
			},
			current,
			async () => {
				await Promise.all([reader.close(), employees?.close()]);
			},
		),
	};
}
