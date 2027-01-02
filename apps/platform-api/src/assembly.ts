import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveApprovedConnectionSystemAccessV1 } from "@agent-infra/contracts/connection-consumer-profile";
import {
	type WorkspaceCheckpointPodProfileV1,
	WorkspaceCheckpointPodProfileV1Schema,
} from "@agent-infra/contracts/files";
import { NativeMetadataCommandsProjectionV2Schema } from "@agent-infra/contracts/runtime";
import {
	type ObjectStorageDataV1,
	requireEvaluationObjectStorageV1,
} from "@agent-infra/object-storage";
import {
	type AgentConfigurationAuthorityContextV1,
	type AgentConfigurationUseCaseDependenciesV1,
	type AgentManagementActorContextV1,
	type ApiPrincipalV1,
	type ApplicationCredentialMaterialConfigurationV1,
	type ConversationTaskAdmissionPolicyV1,
	createAgentApiCreationV1,
	createAgentApiLifecycleV1,
	createAgentConfigurationUseCaseV1,
	createAgentConnectionAssociationUseCaseV1,
	createAgentDefaultRelayKeyUseCaseV1,
	createAgentManagementV1,
	createApplicationApiCredentialIssuerV1,
	createApplicationApiCredentialManagementV1,
	createApplicationCredentialMaterialDeliveryV1,
	createApplicationFoundationUseCaseV1,
	createApplicationMaterialGrantUseCaseV1,
	createApplicationModelCandidatesUseCaseV1,
	createApplicationRegistrationUseCaseV1,
	createApplicationRevisionUseCaseV1,
	createConnectionRegistrationOwnerReaderV1,
	createConversationExecutionUseCaseV1,
	createEvaluationDataV1,
	createEvaluationExperimentsV1,
	createNativeCapabilityAdmissionUseCaseV1,
	createNativeCapabilityAdmissionUseCaseV6,
	createPersonalApiAgentReadUseCaseV1,
	createPersonalApiCredentialUseCaseV1,
	createPersonalRelayKeyUseCaseV1,
	createRecentPersonalConversationsUseCaseV1,
	createSkillHubAgentBindingUseCaseV1,
	type EvaluationAnalysisPolicyV1,
	type EvaluationPolicyV1,
	type FileLimitDeclarationSubjectV1,
	type FileLimitDeclarationsV1,
	type FileScopeV1,
	type NativeCapabilityAdmissionV6AuthorizationReader,
	type NativeCapabilityMetadataRevalidationPortV1,
	readFileLimitDeclarationV1,
	resolveFileLimitsV1,
	type WecomIdentityPortV1,
	workspaceSnapshotUploadPolicyV1,
	writeFileLimitDeclarationV1,
} from "@agent-infra/platform-core";
import {
	ConversationEventWakeHubV1,
	conversationEventWakeChannelV1,
	ExternalServiceStore,
	PostgresAgentConfigurationQueryV1,
	PostgresAgentConfigurationTransactionV1,
	PostgresAgentConnectionAssociationStoreV1,
	PostgresAgentDefaultRelayKeyStoreV1,
	PostgresAgentManagementQueryV1,
	PostgresAgentManagementTransactionV1,
	PostgresApplicationApiCredentialIssuerStoreV1,
	PostgresApplicationCredentialMaterialStoreV1,
	PostgresApplicationFoundationTransactionV1,
	PostgresApplicationMaterialGrantStoreV1,
	PostgresApplicationRegistrationStoreV1,
	PostgresApplicationRevisionTransactionV1,
	PostgresCommitWakeupListenerV1,
	PostgresConnectionConsumerRegistrationStoreV1,
	type PostgresConversationExecutionOptionsV1,
	PostgresConversationExecutionTransactionV1,
	PostgresConversationQueryV1,
	PostgresEvaluationAnalysisV1,
	PostgresEvaluationDataStoreV1,
	PostgresEvaluationExperimentsV1,
	PostgresEvaluationFeedbackV1,
	PostgresEvaluationScoringV1,
	PostgresEvaluationTaskAuthorityV1,
	PostgresFileLimitDeclarationStoreV1,
	PostgresOperationsTaskStoreV2,
	PostgresPersonalApiCredentialStoreV1,
	PostgresPersonalRelayKeyStoreV1,
	PostgresPlatformAuditQueryV1,
	type PostgresPlatformUserDisablesV1,
	PostgresRuntimeSafetyEvidenceStoreV1,
	PostgresScopedPlatformAuditQueryV1,
	PostgresSkillHubAgentBindingAdmissionV1,
	PostgresTaskAuthorizationStoreV1,
	PostgresWorkspaceSnapshotUploadStoreV1,
} from "@agent-infra/platform-store";
import type { SecretEncryptorV1 } from "@agent-infra/secret-store";
import {
	createWecomChannelAdmissionV1,
	type WecomCallbackKeysV1,
} from "@agent-infra/wecom";
import type { PlatformAppDependencies } from "./app.js";
import { createPostgresBrowserCommandAdmissionV1 } from "./browser-command-admission.js";
import type { ConnectionCapabilityV1 } from "./connection-consumer-profile.js";
import {
	assemblePlatformFilesV1,
	type PlatformFileDeploymentV1,
} from "./file-assembly.js";
import type { AgentDefaultRelayKeyRoutesDependencies } from "./http/agent-default-relay-key-routes.js";
import { createApplicationCredentialProcessDeliveryV1 } from "./http/application-api-credential-routes.js";
import { createBrowserHandoffPageClient } from "./http/browser-handoff-page-route.js";
import type { ConfigurationRoutesDependencies } from "./http/configuration-routes.js";
import type {
	ConversationAuthorization,
	ConversationBrowserCommandPortV1,
	ConversationModelSelectionReaderV1,
} from "./http/conversation-routes.js";
import type { DeploymentConfigurationRoutesDependencies } from "./http/deployment-configuration-routes.js";
import type { DirectoryRouteDependencies } from "./http/directory-routes.js";
import {
	type IdentityAdapter,
	type IdentityContext,
	resolveCurrentMaterialGrantActor,
	resolveCurrentTaskUser,
	resolveCurrentTaskUser as resolveMaintenanceUser,
} from "./http/identity.js";
import { maintenanceTransportFromEnvironment } from "./http/maintenance-terminal.js";
import type { NativeCapabilityInvocationRouteDependenciesV1 } from "./http/native-capability-invocation-routes.js";
import type { NativeMetadataCurrentRouteDependenciesV1 } from "./http/native-metadata-current-routes.js";
import type { NativeMetadataRoutesDependenciesV1 } from "./http/native-metadata-routes.js";
import type { SkillHubAgentBindingRoutesDependenciesV1 } from "./http/skill-hub-agent-binding-routes.js";
import { createTaskRoutesDependenciesV1 } from "./http/task-dependencies.js";
import type { ManagementRouteDependencies } from "./http/v2-management-routes.js";
import type { WorkspaceSnapshotRouteDependenciesV1 } from "./http/workspace-snapshot-routes.js";
import { maintenanceSshFromEnvironment } from "./maintenance-terminal-ssh.js";
import { observeModelAdmissionIdentity } from "./model-admission-observation.js";
import { createNativeCapabilityMetadataRevalidationV1 } from "./native-capability-metadata.js";
import {
	createPlatformProjectionReaders,
	type PresentPlatformAgent,
} from "./projection.js";
import { createWorkerRuntimeModelDirectoryTransportV1 } from "./runtime-model-directory-transport.js";
import {
	createConversationModelSelectionReaderV1,
	createRuntimeModelSelectionReaderFromStoreV1,
} from "./runtime-model-selection-reader.js";
import {
	createRuntimeNativeMetadataCurrentCheckerV1,
	createRuntimeNativeMetadataRequestRegistryV1,
	type RuntimeNativeMetadataRequestRegistryV1,
} from "./runtime-native-metadata-current.js";
import { createRuntimeNativeMetadataWorkerReaderV1 } from "./runtime-native-metadata-reader.js";
import { createRuntimeNativeMetadataScopeResolverV1 } from "./runtime-native-metadata-scope-resolver.js";
import { createPlatformWorkerNativeMetadataGatewayClientV1 } from "./runtime-native-metadata-worker-client.js";
import { createWorkerSavedKeyCandidatesTransportV1 } from "./saved-key-candidates-transport.js";
import {
	assembleSkillHubReadApiV1,
	type SkillHubProviderImportDeploymentV1,
} from "./skill-hub-read-assembly.js";
import {
	assembleWecomApiV1,
	assembleWecomReceiptApiV1,
	type WecomApiDeploymentV1,
} from "./wecom-assembly.js";
import {
	assembleWecomSetupApiV1,
	type WecomBotQrConfigurationV1,
} from "./wecom-setup-assembly.js";
import {
	startWorkspaceSnapshotGcV1,
	type WorkspaceSnapshotGcDeploymentV1,
} from "./workspace-snapshot-gc.js";
import {
	createWorkspaceSnapshotServiceV1,
	type WorkspaceSnapshotServiceOptionsV1,
} from "./workspace-snapshot-service.js";
import { createWorkspaceSnapshotFileSpoolV1 } from "./workspace-snapshot-spool.js";

type Admissions = Omit<AgentConfigurationUseCaseDependenciesV1, "transaction">;

interface AssemblyQueries {
	readonly configurationQuery: PostgresAgentConfigurationQueryV1;
}

export interface PlatformApiAssemblyInput {
	readonly candidateAgentId?: string;
	readonly candidateAdmission?: import("@agent-infra/platform-store").PostgresConversationExecutionOptionsV1["candidateAdmission"];
	readonly connectionRegistrationOwnerRead?: {
		readonly readOnlyPolicy?: PlatformApiAssemblyInput["connectionConsumerRegistration"];
		readonly credentialHash: string;
		readonly directorySource: string;
		readonly readIdentity: Parameters<
			typeof createConnectionRegistrationOwnerReaderV1
		>[0]["readIdentity"];
	};
	readonly operations?: import("@agent-infra/observability/operations").OperationsConfigurationV2;
	/** Explicit deployment policy; absent keeps dynamic Consumer registration disabled. */
	readonly connectionConsumerRegistration?: import("@agent-infra/platform-core").ConnectionConsumerRegistrationPolicyV1;
	/**
	 * Optional fail-closed deployment boundary. The deployment must supply the
	 * credential resolver, archive validator, object storage transaction, quota,
	 * owner authorization and audit implementation; assembly never invents them.
	 */
	readonly workspaceSnapshots?: WorkspaceSnapshotRouteDependenciesV1;
	/** Deployment-owned object storage/spool/store/quota; absent keeps snapshot routes disabled. */
	readonly workspaceSnapshotDeployment?: Omit<
		WorkspaceSnapshotServiceOptionsV1,
		"credentials" | "store" | "quota"
	> &
		Partial<
			Pick<WorkspaceSnapshotServiceOptionsV1, "credentials" | "store" | "quota">
		> & {
			readonly storage: WorkspaceSnapshotServiceOptionsV1["storage"] &
				Pick<ObjectStorageDataV1, "scan">;
			readonly gc?: WorkspaceSnapshotGcDeploymentV1;
		};
	readonly workspaceCheckpointProfile?: WorkspaceCheckpointPodProfileV1;
	readonly sessionSandboxReserves?: import("@agent-infra/platform-core").SessionSandboxReserveConfigurationV1;
	readonly sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[];
	readonly codexWorkspaceSummary?: import("@agent-infra/model-catalog").CodexWorkspaceSummaryReleaseV1;
	readonly connectionHistoricalRevocation?: import("@agent-infra/platform-core").ConnectionHistoricalRevocationDeploymentV1;
	readonly connectionInstallation?: {
		readonly publicOrigin: string;
		readonly manualInstallation?: import("@agent-infra/platform-store").ConnectionManualInstallationPolicyInputV1;
		readonly configuration?: RuntimeOAuthConfigurationV1;
		readonly profile?: unknown;
		readonly approval?: unknown;
		readonly bindingsByAgent?: Readonly<
			Record<
				string,
				import("@agent-infra/platform-store").ConnectionInstallationBindingInputV1
			>
		>;
		readonly bindingsByAgentAndPrincipal?: Readonly<
			Record<
				string,
				Readonly<
					Record<
						string,
						import("@agent-infra/platform-store").ConnectionInstallationBindingInputV1
					>
				>
			>
		>;
	};
	readonly connectionInstallationCallback?: {
		readonly forward: import("./http/connection-installation-callback-routes.js").ConnectionInstallationCallbackRouteDependenciesV1["forward"];
		readonly isTrustedProxyRequest?: (request: Request) => boolean;
	};
	readonly applicationCredentialMaterialDelivery?: ApplicationCredentialMaterialConfigurationV1;
	readonly applicationCredentialDelivery?: Parameters<
		typeof createApplicationCredentialProcessDeliveryV1
	>[0];
	readonly agentApiCreation?: {
		readonly allowedPrincipals: readonly ApiPrincipalV1[];
		readonly loadAuthorityContext: () => Promise<AgentConfigurationAuthorityContextV1>;
		readonly admissions?: Parameters<
			typeof createAgentApiCreationV1
		>[0]["admissions"];
		readonly defaultRelayKey?: Parameters<
			typeof createAgentApiCreationV1
		>[0]["defaultRelayKey"];
		readonly prepareSecrets?: Parameters<
			typeof createAgentApiCreationV1
		>[0]["prepareSecrets"];
	};
	readonly requestScope?: PlatformAppDependencies["requestScope"];
	readonly files?: PlatformFileDeploymentV1;
	readonly evaluation?: {
		close?: () => Promise<void>;
		loadPolicy: () => Promise<EvaluationPolicyV1>;
		loadExperimentPolicy?: () => Promise<unknown>;
		loadAnalysisPolicy?: () => Promise<EvaluationAnalysisPolicyV1>;
		storage: ObjectStorageDataV1;
	};
	readonly databaseUrl: string;
	readonly taskAdmissionPolicy: ConversationTaskAdmissionPolicyV1;
	readonly conversationReplayWindow?: number;
	readonly conversationReplayWindowMs?: number;
	readonly conversationEventWindow?: number;
	readonly identity: IdentityAdapter;
	readonly userGovernance?: PostgresPlatformUserDisablesV1;
	readonly personalRelayKeys?: Pick<
		Parameters<typeof createPersonalRelayKeyUseCaseV1>[0],
		"currentIdentity" | "confirmUsage" | "validate" | "encrypt"
	>;
	readonly agentDefaultRelayKeys?: Omit<
		Parameters<typeof createAgentDefaultRelayKeyUseCaseV1>[0],
		"transaction"
	>;
	/**
	 * Owner Connection association (Spec §13.5.7): read-only verifier from the one-time
	 * system access and the ADR 0002 public-key encryptor. Absent keeps the routes off.
	 */
	readonly connectionAssociation?: Pick<
		Parameters<typeof createAgentConnectionAssociationUseCaseV1>[0],
		"verify" | "encrypt" | "responseCredentialRecovery"
	>;
	readonly enforceDefaultRelayKey?: boolean;
	readonly readModelDisplayNames?: AgentDefaultRelayKeyRoutesDependencies["readModelDisplayNames"];
	readonly readRequestedModelDisplayName?: PostgresConversationExecutionOptionsV1["readRequestedModelDisplayName"];
	readonly admissions: Admissions | ((queries: AssemblyQueries) => Admissions);
	readonly externalServiceEncryptor?: SecretEncryptorV1;
	readonly deploymentConfiguration?: DeploymentConfigurationRoutesDependencies;
	readonly connectionCapability?: ConnectionCapabilityV1;
	readonly allocateApplicationIds: ManagementRouteDependencies["allocateApplicationIds"];
	readonly prepareApplicationSecrets: ManagementRouteDependencies["prepareSecretReplacements"];
	readonly prepareConfigurationSecrets: ConfigurationRoutesDependencies["prepareSecretReplacements"];
	readonly presentAgent:
		| PresentPlatformAgent
		| { readonly create: (queries: AssemblyQueries) => PresentPlatformAgent };
	readonly wecom?: WecomApiDeploymentV1;
	readonly wecomIdentity?: WecomIdentityPortV1;
	readonly wecomCredentialEncryptionKeys?: unknown;
	readonly wecomApplicationSetup?: {
		readonly publicOrigin: string;
		readonly agentIds?: readonly string[];
		readonly callbackKeys: WecomCallbackKeysV1;
		readonly replyEncryptionPublicKeyPem: string;
	};
	readonly wecomBotQr?: WecomBotQrConfigurationV1;
	readonly directory?: DirectoryRouteDependencies;
	/** Runtime-owned custom ACP model directory; never derived from ModelCatalog. */
	readonly modelSelection?: ConversationModelSelectionReaderV1;
	/** Deployment-owned API → Worker model-directory service boundary. */
	readonly modelDirectory?: {
		readonly baseUrl: string;
		readonly serviceToken: string;
		readonly fetch?: typeof fetch;
	};
	/** Deployment-owned API → Worker saved-Key candidate read boundary. */
	readonly savedKeyCandidates?: {
		readonly baseUrl: string;
		readonly serviceToken: string;
		readonly fetch?: typeof fetch;
	};
	/** Optional deployment-owned public native metadata reader. */
	readonly browserHandoffWorker?: {
		readonly baseUrl: string;
		readonly serviceToken: string;
	};
	readonly nativeMetadata?: Pick<NativeMetadataRoutesDependenciesV1, "reader">;
	/** Fixed API → Worker ingress; the Store scope resolver is assembled here. */
	readonly nativeMetadataWorker?: {
		readonly baseUrl: string;
		readonly serviceToken: string;
		readonly fetch?: typeof fetch;
		readonly transportTimeoutMs?: number;
		readonly requestRegistry?: RuntimeNativeMetadataRequestRegistryV1;
		readonly instanceUid?: string;
	};
	/** Optional deployment-owned native capability admission route. */
	readonly nativeCapabilityInvocation?: PlatformAppDependencies["nativeCapabilityInvocation"];
	/** Trusted metadata revalidation for the default native capability admission path. */
	readonly nativeCapabilityMetadata?: NativeCapabilityMetadataRevalidationPortV1;
	/** Deployment-owned API → Worker Browser command bridge. */
	readonly browserCommands?: ConversationBrowserCommandPortV1;
	/** Optional deployment-owned Worker current-confirmation route. */
	readonly nativeMetadataCurrent?: NativeMetadataCurrentRouteDependenciesV1;
	/** Optional deployment-owned Provider registry and admission pipeline. */
	readonly providerImport?: SkillHubProviderImportDeploymentV1;
	/** Optional deployment-owned platform identity route for custom Agents. */
	readonly customAgentGateway?: Omit<
		NonNullable<PlatformAppDependencies["customAgentGateway"]>,
		"identity" | "authorizeAgent"
	>;
	/**
	 * 部署级固定 Agent Version（工程 Spec §11.6）。必须与 Worker 的
	 * `skillMaterialization.agentVersion` 取同一值；缺失时 Skill 绑定读写不可用。
	 */
	readonly agentVersion?: string;
}

export interface PlatformApiAssembly {
	readonly dependencies: PlatformAppDependencies;
	readonly sessionComputeRecovery: PostgresConversationExecutionTransactionV1["sessionComputeRecovery"];
	readonly readOrdinaryDeploymentState: PostgresConversationExecutionTransactionV1["readOrdinaryDeploymentState"];
	readonly readWorkerNetworkMounts: PostgresConversationExecutionTransactionV1["readWorkerNetworkMounts"];
	readonly readOrdinaryWorkerCapacity: PostgresConversationExecutionTransactionV1["readOrdinaryWorkerCapacity"];
	readResourceSnapshot: PostgresConversationQueryV1["readResourceSnapshot"];
	close(): Promise<void>;
}

export function assemblePlatformApi(
	input: PlatformApiAssemblyInput,
): PlatformApiAssembly {
	const readOnlyPolicy = input.connectionRegistrationOwnerRead?.readOnlyPolicy;
	const ownerPolicy = readOnlyPolicy ?? input.connectionConsumerRegistration;
	if (
		input.connectionRegistrationOwnerRead &&
		(!ownerPolicy || (readOnlyPolicy && input.connectionConsumerRegistration))
	)
		throw new Error("CONNECTION_REGISTRATION_OWNER_CONFIGURATION_INVALID");
	if (input.evaluation)
		requireEvaluationObjectStorageV1(input.evaluation.storage);
	if (
		input.nativeMetadataWorker &&
		input.nativeMetadataCurrent &&
		!input.nativeMetadataWorker.requestRegistry
	)
		throw new Error("PLATFORM_NATIVE_METADATA_REQUEST_REGISTRY_REQUIRED");
	if (input.wecomApplicationSetup && !input.wecomCredentialEncryptionKeys)
		throw new Error("WeCom application setup requires encryption keys");
	if (
		input.wecomCredentialEncryptionKeys &&
		!input.wecom &&
		!input.wecomIdentity
	)
		throw new Error("WeCom setup requires a receipt identity deployment");
	if (
		(input.wecom || input.wecomApplicationSetup) &&
		!input.wecom?.userDirectory &&
		typeof input.identity.resolveUser !== "function"
	)
		throw new Error(
			"WeCom message admission requires a trusted user directory",
		);
	if (
		input.agentApiCreation &&
		typeof input.agentApiCreation.loadAuthorityContext !== "function"
	)
		throw new Error("Agent API creation requires authority context");
	const workspaceCheckpointProfile =
		WorkspaceCheckpointPodProfileV1Schema.optional().parse(
			input.workspaceCheckpointProfile,
		);
	const userDirectory = {
		resolveUser: (userId: string) =>
			resolveCurrentTaskUser(input.identity, userId, randomUUID()),
	};
	const wecomSetup = input.wecomCredentialEncryptionKeys
		? assembleWecomSetupApiV1({
				databaseUrl: input.databaseUrl,
				identity: input.identity,
				encryptionKeys: input.wecomCredentialEncryptionKeys,
				...(input.wecomApplicationSetup
					? { application: input.wecomApplicationSetup }
					: {}),
				...(input.wecomBotQr ? { botQr: input.wecomBotQr } : {}),
			})
		: undefined;
	const wecomDeployment =
		(input.wecom
			? {
					...input.wecom,
					userDirectory: input.wecom.userDirectory ?? userDirectory,
				}
			: undefined) ??
		(input.wecomApplicationSetup && input.wecomIdentity
			? {
					identity: input.wecomIdentity,
					userDirectory,
					replyEncryptionPublicKeyPem:
						input.wecomApplicationSetup.replyEncryptionPublicKeyPem,
					resolveBinding: async () => null,
					observe: () => {},
				}
			: undefined);
	const resolveWecomBinding = wecomDeployment
		? (reference: string) =>
				wecomSetup
					? wecomSetup.resolveBinding(reference, (bindingReference) =>
							wecomDeployment.resolveBinding(bindingReference),
						)
					: wecomDeployment.resolveBinding(reference)
		: undefined;
	const savedKeyCandidatesTransport = input.savedKeyCandidates
		? createWorkerSavedKeyCandidatesTransportV1(input.savedKeyCandidates)
		: undefined;
	const wecom =
		wecomDeployment && resolveWecomBinding
			? assembleWecomApiV1(input.databaseUrl, {
					...wecomDeployment,
					sdkSessionWriteApprovals: input.sdkSessionWriteApprovals,
					candidateAgentId: input.candidateAgentId,
					workspaceCheckpointProfile,
					confirmSavedPersonalRelayKey:
						savedKeyCandidatesTransport?.confirmSavedPersonalRelayKey,
					maximumWaitingTasksPerAgent:
						input.taskAdmissionPolicy.maximumWaitingTasksPerAgent,
					resolveBinding: resolveWecomBinding,
					...(wecomSetup
						? {
								verifyCallback: wecomSetup.verifyCallback,
								acceptMessages: wecomSetup.acceptMessages,
							}
						: {}),
				})
			: undefined;
	const wecomReceipts =
		!wecom && input.wecomIdentity
			? assembleWecomReceiptApiV1(input.databaseUrl, input.wecomIdentity, {
					sdkSessionWriteApprovals: input.sdkSessionWriteApprovals,
				})
			: undefined;
	const evaluationStore = input.evaluation
		? new PostgresEvaluationDataStoreV1({
				databaseUrl: input.databaseUrl,
				directory: userDirectory,
			})
		: undefined;

	const externalStore = input.externalServiceEncryptor
		? new ExternalServiceStore(input.databaseUrl)
		: undefined;
	const evaluationOptions = input.evaluation?.loadExperimentPolicy
		? {
				databaseUrl: input.databaseUrl,
				directory: userDirectory,
				candidateAgentId: input.candidateAgentId,
				loadDataPolicy: input.evaluation.loadPolicy,
				relayDirectory: externalStore,
				loadExperimentPolicy: input.evaluation.loadExperimentPolicy,
				storage: input.evaluation.storage,
				taskPolicy: input.taskAdmissionPolicy,
				workspaceCheckpointProfile,
				sdkSessionWriteApprovals: input.sdkSessionWriteApprovals,
			}
		: undefined;
	const evaluationExperiments = evaluationOptions
		? new PostgresEvaluationExperimentsV1(evaluationOptions)
		: undefined;
	const evaluationScoring = evaluationOptions
		? new PostgresEvaluationScoringV1(evaluationOptions)
		: undefined;
	const evaluationAnalysis =
		evaluationOptions && input.evaluation?.loadAnalysisPolicy
			? new PostgresEvaluationAnalysisV1({
					...evaluationOptions,
					loadAnalysisPolicy: input.evaluation.loadAnalysisPolicy,
				})
			: undefined;
	const evaluationFeedback = input.evaluation?.loadAnalysisPolicy
		? new PostgresEvaluationFeedbackV1({
				databaseUrl: input.databaseUrl,
				directory: userDirectory,
				loadPolicy: input.evaluation.loadAnalysisPolicy,
			})
		: undefined;
	const evaluationTaskAuthority = evaluationOptions
		? new PostgresEvaluationTaskAuthorityV1({
				databaseUrl: input.databaseUrl,
				directory: userDirectory,
				loadPolicy: {
					data: evaluationOptions.loadDataPolicy,
					experiment: evaluationOptions.loadExperimentPolicy,
				},
			})
		: undefined;
	const foundationTransaction = new PostgresApplicationFoundationTransactionV1({
		databaseUrl: input.databaseUrl,
		userDirectory,
		connectionConsumerRegistration: input.connectionConsumerRegistration,
		...(input.agentApiCreation
			? {
					apiCreation: {
						allowedPrincipals: input.agentApiCreation.allowedPrincipals,
						loadAuthorityContext: input.agentApiCreation.loadAuthorityContext,
						observeIdentity: observeModelAdmissionIdentity,
					},
				}
			: {}),
	});
	const revisionTransaction = new PostgresApplicationRevisionTransactionV1({
		databaseUrl: input.databaseUrl,
	});
	const managementTransaction = new PostgresAgentManagementTransactionV1({
		databaseUrl: input.databaseUrl,
		userDirectory,
		connectionConsumerRegistration: input.connectionConsumerRegistration,
	});
	const managementQuery = new PostgresAgentManagementQueryV1({
		databaseUrl: input.databaseUrl,
	});
	const configurationTransaction = new PostgresAgentConfigurationTransactionV1({
		databaseUrl: input.databaseUrl,
	});
	const configurationQuery = new PostgresAgentConfigurationQueryV1({
		databaseUrl: input.databaseUrl,
	});
	const auditQuery = new PostgresPlatformAuditQueryV1({
		databaseUrl: input.databaseUrl,
	});
	const scopedAuditQuery = new PostgresScopedPlatformAuditQueryV1({
		databaseUrl: input.databaseUrl,
	});
	const taskAuthorization = new PostgresTaskAuthorizationStoreV1({
		databaseUrl: input.databaseUrl,
	});
	const installationStore = (() => {
		if (!input.connectionInstallation) return undefined;
		try {
			return new PostgresConnectionInstallationAuthorizationTransactionV1({
				databaseUrl: input.databaseUrl,
				directory: userDirectory,
				...input.connectionInstallation,
				candidateAdmission: input.candidateAdmission,
				connectionConsumerRegistration: input.connectionConsumerRegistration,
			});
		} catch {
			return undefined;
		}
	})();
	const installationCallbackConfiguration =
		installationStore?.callbackConfiguration;
	// §13.5.1 exception items 4 and 6: the operations entry exists only with the
	// same approved exception that opens the manual route; production deployment
	// drops that approval while the exception stays dormant (#4199 C2).
	const principalPinStore = (() => {
		const policy = input.connectionInstallation?.manualInstallation;
		if (!policy) return undefined;
		try {
			return new PostgresConnectionPrincipalPinAdministrationV1({
				databaseUrl: input.databaseUrl,
				policy,
			});
		} catch {
			return undefined;
		}
	})();
	const installationCallbackTarget =
		installationCallbackConfiguration ??
		(installationStore && input.connectionInstallation?.manualInstallation
			? (() => {
					const approved = resolveApprovedConnectionSystemAccessV1(
						input.connectionInstallation.manualInstallation.systemAccess,
						input.connectionInstallation.manualInstallation.approval,
					);
					return approved.status === "available"
						? {
								callbackUrl: approved.system.oauthCallbackUrl,
								issuer: approved.system.issuer,
							}
						: undefined;
				})()
			: undefined);

	const personalApiCredentialStore = new PostgresPersonalApiCredentialStoreV1({
		databaseUrl: input.databaseUrl,
	});
	const applicationRegistrationStore =
		new PostgresApplicationRegistrationStoreV1({
			databaseUrl: input.databaseUrl,
		});
	const applicationApiCredentialStore =
		new PostgresApplicationApiCredentialIssuerStoreV1({
			databaseUrl: input.databaseUrl,
		});
	const applicationCredentialMaterialStore =
		new PostgresApplicationCredentialMaterialStoreV1({
			databaseUrl: input.databaseUrl,
		});
	const applicationCredentialMaterialDelivery =
		createApplicationCredentialMaterialDeliveryV1({
			store: applicationCredentialMaterialStore,
			userDirectory: {
				resolveUser: (userId) =>
					resolveCurrentTaskUser(input.identity, userId, randomUUID()),
			},
			configuration: input.applicationCredentialMaterialDelivery,
		});
	const applicationApiCredentials = createApplicationApiCredentialIssuerV1({
		store: applicationApiCredentialStore,
		userDirectory: {
			resolveUser: (userId) =>
				resolveCurrentTaskUser(input.identity, userId, randomUUID()),
		},
		delivery: input.applicationCredentialDelivery
			? createApplicationCredentialProcessDeliveryV1(
					input.applicationCredentialDelivery,
				)
			: undefined,
	});
	const applicationMaterialGrantStore =
		new PostgresApplicationMaterialGrantStoreV1({
			databaseUrl: input.databaseUrl,
		});
	const skillHubRead = assembleSkillHubReadApiV1(input);
	const skillHubBindingAdmission = new PostgresSkillHubAgentBindingAdmissionV1({
		databaseUrl: input.databaseUrl,
	});
	const applicationMaterialGrants = createApplicationMaterialGrantUseCaseV1({
		store: applicationMaterialGrantStore,
		resolveCurrentActor: (userId) =>
			resolveCurrentMaterialGrantActor(input.identity, userId, randomUUID()),
		resolveUser: async (userId) => {
			const user = await resolveCurrentTaskUser(
				input.identity,
				userId,
				randomUUID(),
			);
			return user ? { accountStatus: user.accountStatus } : null;
		},
	});
	const personalRelayKeyStore = input.personalRelayKeys
		? new PostgresPersonalRelayKeyStoreV1({ databaseUrl: input.databaseUrl })
		: undefined;
	const personalRelayKeys =
		personalRelayKeyStore && input.personalRelayKeys
			? createPersonalRelayKeyUseCaseV1({
					transaction: personalRelayKeyStore,
					currentIdentity: input.personalRelayKeys.currentIdentity,
					confirmUsage: input.personalRelayKeys.confirmUsage,
					validate: input.personalRelayKeys.validate,
					encrypt: input.personalRelayKeys.encrypt,
				})
			: undefined;
	const agentDefaultRelayKeyStore = input.agentDefaultRelayKeys
		? new PostgresAgentDefaultRelayKeyStoreV1({
				databaseUrl: input.databaseUrl,
			})
		: undefined;
	const agentDefaultRelayKeys =
		agentDefaultRelayKeyStore && input.agentDefaultRelayKeys
			? createAgentDefaultRelayKeyUseCaseV1({
					...input.agentDefaultRelayKeys,
					transaction: agentDefaultRelayKeyStore,
				})
			: undefined;
	const connectionAssociationStore = input.connectionAssociation
		? new PostgresAgentConnectionAssociationStoreV1({
				databaseUrl: input.databaseUrl,
				directory: userDirectory,
			})
		: undefined;
	const connectionAssociations =
		connectionAssociationStore && input.connectionAssociation
			? createAgentConnectionAssociationUseCaseV1({
					...input.connectionAssociation,
					transaction: connectionAssociationStore,
					...(input.connectionConsumerRegistration
						? { registrationPolicy: input.connectionConsumerRegistration }
						: {}),
				})
			: undefined;
	const agentDefaultRelayKeyPorts = input.agentDefaultRelayKeys
		? {
				...input.agentDefaultRelayKeys,
				current: (agentId: string) =>
					agentDefaultRelayKeyStore
						? agentDefaultRelayKeyStore.execute((transaction) =>
								transaction.current(agentId),
							)
						: Promise.resolve(null),
			}
		: undefined;
	const personalApiCredentials = createPersonalApiCredentialUseCaseV1({
		transaction: personalApiCredentialStore,
		userDirectory,
	});
	const applications = createApplicationRegistrationUseCaseV1({
		store: applicationRegistrationStore,
		userDirectory,
	});
	const personalApiAgentRead = createPersonalApiAgentReadUseCaseV1({
		transaction: personalApiCredentialStore,
		userDirectory,
	});
	const snapshotUploadPolicy = input.workspaceSnapshotDeployment
		? workspaceSnapshotUploadPolicyV1.parse(
				input.workspaceSnapshotDeployment.uploadPolicy ??
					workspaceSnapshotUploadPolicyV1.defaults,
			)
		: undefined;
	const snapshotStore = input.workspaceSnapshotDeployment
		? new PostgresWorkspaceSnapshotUploadStoreV1(input.databaseUrl)
		: undefined;
	const snapshotSpool = input.workspaceSnapshotDeployment
		? (input.workspaceSnapshotDeployment.spool ??
			createWorkspaceSnapshotFileSpoolV1({
				maximumActiveSpools: snapshotUploadPolicy?.maximumConcurrentUploads,
			}))
		: undefined;
	function snapshotServiceFor(
		material: string,
		metadata?: { requestId: string; traceId: string },
	) {
		const deployment = input.workspaceSnapshotDeployment;
		if (!deployment || !snapshotStore)
			throw new Error("Snapshot deployment unavailable");
		const bound = snapshotStore.forCredential(
			material,
			userDirectory,
			metadata,
		);
		return createWorkspaceSnapshotServiceV1({
			...deployment,
			uploadPolicy: snapshotUploadPolicy,
			spool: snapshotSpool,
			credentials: deployment.credentials ?? bound.credentials,
			store: deployment.store ?? bound.store,
			quota: deployment.quota ?? bound.quota,
		});
	}
	const workspaceSnapshotService:
		| WorkspaceSnapshotRouteDependenciesV1
		| undefined = input.workspaceSnapshotDeployment
		? {
				upload: (request) =>
					snapshotServiceFor(request.material, request).upload(request),
				list: (material, metadata) =>
					snapshotServiceFor(material, metadata).list(material),
				get: (material, id, metadata) =>
					snapshotServiceFor(material, metadata).get(material, id),
				remove: (material, id, metadata) =>
					snapshotServiceFor(material, metadata).remove(material, id),
			}
		: undefined;
	if (workspaceSnapshotService && snapshotStore)
		workspaceSnapshotService.browser = {
			identity: input.identity,
			list: (userId) =>
				snapshotStore.list({
					kind: "user",
					id: userId,
					scopes: ["agent:read"],
				}),
		};
	const conversationTransaction =
		new PostgresConversationExecutionTransactionV1({
			candidateAdmission: input.candidateAdmission,
			codexWorkspaceSummary: input.codexWorkspaceSummary,
			archiveRecoveryWriteEnabled:
				process.env.PLATFORM_ORIGINAL_TURN_ARCHIVE_RECOVERY_WRITE === "true",
			relayDirectory: externalStore,
			confirmSavedPersonalRelayKey:
				savedKeyCandidatesTransport?.confirmSavedPersonalRelayKey,
			sessionSandboxReserves: input.sessionSandboxReserves,
			sdkSessionWriteApprovals: input.sdkSessionWriteApprovals,
			workspaceCheckpointProfile,
			databaseUrl: input.databaseUrl,
			userDirectory,
			evaluationPolicy: evaluationOptions
				? {
						data: evaluationOptions.loadDataPolicy,
						experiment: evaluationOptions.loadExperimentPolicy,
					}
				: undefined,
			...(input.readRequestedModelDisplayName
				? { readRequestedModelDisplayName: input.readRequestedModelDisplayName }
				: {}),
		});
	// Spec §18.5.1: read side of Worker-validated Runtime safety evidence. It only reads rows
	// the Worker appended; without an enabled acceptance window there are none.
	const runtimeSafetyEvidence = new PostgresRuntimeSafetyEvidenceStoreV1({
		databaseUrl: input.databaseUrl,
	});
	const conversationQuery = new PostgresConversationQueryV1({
		codexWorkspaceSummary: input.codexWorkspaceSummary,
		evaluationCurrent: evaluationTaskAuthority
			? evaluationTaskAuthority.conversationCurrent.bind(
					evaluationTaskAuthority,
				)
			: undefined,
		databaseUrl: input.databaseUrl,
		...(input.conversationReplayWindow === undefined
			? {}
			: { replayWindow: input.conversationReplayWindow }),
		...(input.conversationReplayWindowMs === undefined
			? {}
			: { replayWindowMs: input.conversationReplayWindowMs }),
		...(input.conversationEventWindow === undefined
			? { eventWindow: 200 }
			: { eventWindow: input.conversationEventWindow }),
	});
	if (
		input.nativeMetadata !== undefined &&
		input.nativeMetadataWorker !== undefined
	)
		throw new Error("PLATFORM_NATIVE_METADATA_DUPLICATE");
	const nativeMetadataRequestRegistry = input.nativeMetadataWorker
		? (input.nativeMetadataWorker.requestRegistry ??
			createRuntimeNativeMetadataRequestRegistryV1({
				instanceUid: input.nativeMetadataWorker.instanceUid,
			}))
		: undefined;
	const maintenanceTransport = maintenanceTransportFromEnvironment();
	const consumerImage = process.env.PLATFORM_MAINTENANCE_CONSUMER_IMAGE ?? "";
	const maintenanceDirectory = async (scope: {
		agentId: string;
		actorId: string;
	}) => {
		if (
			!(await configurationQuery.supportsMaintenanceConsumer(
				scope.agentId,
				consumerImage,
			))
		)
			return null;
		return configurationQuery.readMaintenanceDirectory(scope);
	};
	const maintenanceSsh = maintenanceSshFromEnvironment(
		{
			issue: async (input) => {
				if (!(await maintenanceDirectory(input)))
					throw new Error("Maintenance authority unavailable");
				await configurationQuery.issueMaintenanceSshGrant(input);
			},
			redeem: (token) => configurationQuery.redeemMaintenanceSshGrant(token),
			current: async (scope) => {
				const current = await resolveMaintenanceUser(
					input.identity,
					scope.actorId,
					"maintenance-ssh",
				);
				return current?.accountStatus === "active" &&
					current.userId === scope.actorId
					? maintenanceDirectory(scope)
					: null;
			},
		},
		maintenanceTransport,
	);
	const assembledNativeMetadata =
		input.nativeMetadata ??
		(input.nativeMetadataWorker
			? {
					reader: createRuntimeNativeMetadataWorkerReaderV1({
						resolveRequest: createRuntimeNativeMetadataScopeResolverV1({
							query: conversationQuery,
							authorize: (identity, request) =>
								conversationAuthorization.authorize(identity, request),
						}),
						gateway: createPlatformWorkerNativeMetadataGatewayClientV1(
							input.nativeMetadataWorker,
						),
						...(nativeMetadataRequestRegistry
							? { requestRegistry: nativeMetadataRequestRegistry }
							: {}),
					}),
				}
			: undefined);
	if (input.modelSelection !== undefined && input.modelDirectory !== undefined)
		throw new Error("PLATFORM_MODEL_SELECTION_DUPLICATE");
	const runtimeModelSelection =
		input.modelSelection ??
		(input.modelDirectory
			? createRuntimeModelSelectionReaderFromStoreV1({
					query: conversationQuery,
					transport: createWorkerRuntimeModelDirectoryTransportV1(
						input.modelDirectory,
					),
				})
			: undefined);
	const modelSelection = createConversationModelSelectionReaderV1({
		runtimeReader: runtimeModelSelection,
		async readTarget(identity, conversationId) {
			const scope = { actorId: identity.userId, channelId: "web" };
			const target = await conversationQuery.getAuthorizationTarget(
				scope,
				conversationId,
			);
			if (!target) return null;
			const currentUser = await resolveCurrentTaskUser(
				input.identity,
				identity.userId,
				randomUUID(),
			);
			if (currentUser?.accountStatus !== "active") return null;
			const agent = await managementQuery.getAgent(
				{
					kind: "user",
					userId: identity.userId,
					organizationIds: currentUser.organizationIds,
				},
				target.agentId,
			);
			if (!agent) return null;
			const actor = {
				agentId: target.agentId,
				actorId: identity.userId,
				organizationIds: currentUser.organizationIds,
				isAdministrator: identity.roles.includes("system_admin"),
			};
			const result = await configurationQuery.read({
				...actor,
				intent: "discover",
			});
			if (result.outcome !== "found") return null;
			const runtime = await configurationQuery.readRuntimePresentation({
				managementView: "presentation",
				...actor,
				accountStatus: currentUser.accountStatus,
				expected: {
					configurationRevision: result.configuration.revision,
					management: agent.management,
				},
			});
			if (runtime.outcome !== "found")
				throw new Error("Current Runtime capability is unavailable");
			return {
				configuration: result.configuration,
				modelSelectionSupported: runtime.capabilities?.modelSelection === true,
			};
		},
	});

	// Commit wakeups shorten SSE waits; streams keep polling without them (#1561).
	const conversationEventWake = new ConversationEventWakeHubV1();
	const conversationWakeups = new PostgresCommitWakeupListenerV1({
		databaseUrl: input.databaseUrl,
		channel: conversationEventWakeChannelV1,
		onWake: (conversationId) => conversationEventWake.notify(conversationId),
	});
	void conversationWakeups.start().catch(() => {
		console.info(
			JSON.stringify({
				service: "platform-api",
				component: "conversation",
				code: "CONVERSATION_COMMIT_WAKEUP_UNAVAILABLE",
			}),
		);
	});
	const tasks = createTaskRoutesDependenciesV1({
		transaction: conversationTransaction,
		query: conversationQuery,
		policy: input.taskAdmissionPolicy,
	});
	const admissions =
		typeof input.admissions === "function"
			? input.admissions({ configurationQuery })
			: input.admissions;
	const skillHubBinding = createSkillHubAgentBindingUseCaseV1({
		transaction: configurationTransaction,
		authorizationAdmission: admissions.authorizationAdmission,
		bindingAdmission: skillHubBindingAdmission,
		bindingStatus: skillHubBindingAdmission,
		// 部署级固定 Agent Version，与 Worker 的 skillMaterialization.agentVersion 同值（工程 Spec §11.6）。
		...(input.agentVersion !== undefined
			? { agentVersion: input.agentVersion }
			: {}),
	});
	const channelAdmission =
		resolveWecomBinding || wecomSetup
			? {
					channelAdmission: createWecomChannelAdmissionV1(
						resolveWecomBinding ?? (async () => null),
						wecomSetup?.resolveManagedBotAdmission,
					),
				}
			: {};
	const presentAgent =
		typeof input.presentAgent === "function"
			? input.presentAgent
			: input.presentAgent.create({ configurationQuery });
	const foundation = createApplicationFoundationUseCaseV1({
		transaction: foundationTransaction,
		...admissions,
		...channelAdmission,
		...(agentDefaultRelayKeyPorts
			? { defaultRelayKey: agentDefaultRelayKeyPorts }
			: {}),
	});
	const agentApiCreation = input.agentApiCreation
		? createAgentApiCreationV1({
				transaction: foundationTransaction,
				admissions: input.agentApiCreation.admissions ?? admissions,
				...(input.agentApiCreation.defaultRelayKey
					? { defaultRelayKey: input.agentApiCreation.defaultRelayKey }
					: {}),
				...(input.agentApiCreation.prepareSecrets
					? { prepareSecrets: input.agentApiCreation.prepareSecrets }
					: {}),
			})
		: undefined;
	// 重新提交 Key 并更换模型集合（V3）与创建共用同一组 Key 端口（#2421）。
	const defaultRelayKeyPorts = agentDefaultRelayKeyPorts
		? { defaultRelayKey: agentDefaultRelayKeyPorts }
		: {};
	const revision = createApplicationRevisionUseCaseV1({
		transaction: revisionTransaction,
		...admissions,
		...channelAdmission,
		...defaultRelayKeyPorts,
	});
	const management = createAgentManagementV1(managementTransaction);
	const customAgentGateway = input.customAgentGateway
		? {
				...input.customAgentGateway,
				identity: input.identity,
				authorizeAgent: async ({
					identity,
					agentId,
				}: {
					readonly identity: import("./http/identity.js").IdentityContext;
					readonly agentId: string;
				}) => {
					const actor: AgentManagementActorContextV1 = {
						schemaVersion: 1,
						userId: identity.userId,
						organizationIds: identity.organizationIds,
						accountStatus: identity.accountStatus,
						isAdministrator: identity.roles.includes("system_admin"),
					};
					try {
						const decision = await management.resolveAgentAccess(
							{ schemaVersion: 1, agentId, intent: "use" },
							actor,
						);
						return decision.outcome === "allowed" && decision.serviceReady;
					} catch {
						return false;
					}
				},
			}
		: undefined;
	const configuration = createAgentConfigurationUseCaseV1({
		transaction: configurationTransaction,
		...admissions,
		...channelAdmission,
		...defaultRelayKeyPorts,
		applicationAdmission: {
			confirmActiveApplications: (request) =>
				configurationQuery.confirmActiveApplications(request),
		},
	});
	const projections = createPlatformProjectionReaders({
		identity: input.identity,
		managementQuery,
		configurationQuery,
		presentAgent,
		nativeMetadataAvailable: assembledNativeMetadata !== undefined,
	});
	const conversationAuthorization = {
		// 浏览器与 API 只走 Web 渠道；执行期文件访问传入该执行已验签、已持久核对的渠道（#3432）。
		async authorize(
			identity,
			request,
			channelId = "web",
			revalidateOriginalTurnArchive?: true,
		) {
			const currentUser = await resolveCurrentTaskUser(
				input.identity,
				identity.userId,
				randomUUID(),
			);
			if (currentUser === null) return { outcome: "unavailable" };
			if (currentUser.accountStatus !== "active") return { outcome: "revoked" };
			let agentId = request.agentId;
			if (request.conversationId !== undefined) {
				const target = await conversationQuery.getAuthorizationTarget(
					{ actorId: identity.userId, channelId },
					request.conversationId,
				);
				if (!target || (agentId !== undefined && target.agentId !== agentId)) {
					return { outcome: "denied" };
				}
				agentId = target.agentId;
			}
			if (!agentId) return { outcome: "denied" };
			const agent = await managementQuery.getAgent(
				{
					kind: "user",
					userId: identity.userId,
					organizationIds: currentUser.organizationIds,
				},
				agentId,
			);
			if (!agent) return { outcome: "denied" };
			const submitting =
				request.operation === "conversation.create" ||
				request.operation === "message" ||
				request.operation === "regenerate";
			const personalRuntime =
				submitting &&
				agent.management.ownerIds.includes(identity.userId) &&
				(await externalStore?.usesPersonalRuntime(
					agentId,
					identity.userId,
					request.conversationId,
				));
			if (submitting) {
				if (agent.management.status !== "available") {
					return { outcome: "denied" };
				}
				if (
					!personalRuntime &&
					agent.management.serviceAvailability !== "ready"
				) {
					return { outcome: "unavailable" };
				}
			}
			let supportsSupplementaryInstruction = false;
			if (request.operation === "message" && !personalRuntime) {
				const configuration = await configurationQuery.read({
					agentId,
					actorId: identity.userId,
					organizationIds: currentUser.organizationIds,
					isAdministrator: identity.roles.includes("system_admin"),
					intent: "discover",
				});
				if (configuration.outcome !== "found") return { outcome: "denied" };
				const runtime = await configurationQuery.readRuntimePresentation({
					managementView: "presentation",
					agentId,
					actorId: currentUser.userId,
					organizationIds: currentUser.organizationIds,
					accountStatus: currentUser.accountStatus,
					isAdministrator: identity.roles.includes("system_admin"),
					expected: {
						configurationRevision: configuration.configuration.revision,
						management: agent.management,
					},
				});
				if (runtime.outcome !== "found")
					throw new Error("Current Runtime capability is unavailable");
				supportsSupplementaryInstruction =
					runtime.capabilities?.supplementaryInstruction === true;
			}
			const taskBoundary = await taskAuthorization.captureUserBoundary({
				user: currentUser,
				agentId,
				channelId,
			});
			if (!taskBoundary) return { outcome: "denied" };
			if (
				request.operation === "conversation.read" &&
				revalidateOriginalTurnArchive
			) {
				// The SQL reads above may wait in independent pools. Only use the
				// authorization they derived if its directory facts are still current.
				const latestUser = await resolveCurrentTaskUser(
					input.identity,
					identity.userId,
					randomUUID(),
					true,
				);
				if (!latestUser) return { outcome: "unavailable" };
				if (latestUser.accountStatus !== "active")
					return { outcome: "revoked" };
				if (
					!isDeepStrictEqual(
						{
							...latestUser,
							organizationIds: latestUser.organizationIds.toSorted(),
						},
						{
							...currentUser,
							organizationIds: currentUser.organizationIds.toSorted(),
						},
					)
				)
					return { outcome: "denied" };
			}
			return {
				outcome: "allowed",
				authority: {
					schemaVersion: 1,
					actorId: identity.userId,
					agentId,
					channelId,
					authorizationRevision: taskBoundary.agentAuthorizationRevision,
					taskBoundary,
					supportsSupplementaryInstruction,
				},
			};
		},
	} satisfies ConversationAuthorization;
	const assembledNativeMetadataCurrent =
		input.nativeMetadataCurrent ??
		(nativeMetadataRequestRegistry && input.nativeMetadataWorker
			? {
					serviceToken: input.nativeMetadataWorker.serviceToken,
					...createRuntimeNativeMetadataCurrentCheckerV1({
						registry: nativeMetadataRequestRegistry,
						authorize: (identity, request) =>
							conversationAuthorization.authorize(identity, request),
					}),
				}
			: undefined);
	if (
		input.nativeCapabilityInvocation !== undefined &&
		(input.nativeCapabilityMetadata !== undefined ||
			assembledNativeMetadata !== undefined)
	)
		throw new Error("PLATFORM_NATIVE_CAPABILITY_METADATA_DUPLICATE");
	const nativeCapabilityMetadata = input.nativeCapabilityMetadata;
	const createDefaultNativeCapabilityMetadata = assembledNativeMetadata
		? (
				identity: import("./http/identity.js").IdentityContext,
				requestContext: import("./runtime-native-metadata-request-context.js").RuntimeNativeMetadataRequestContextV1,
			) =>
				createNativeCapabilityMetadataRevalidationV1({
					query: conversationQuery,
					reader: assembledNativeMetadata.reader,
					identity,
					requestContext,
				})
		: undefined;
	async function lookupNativeInvocation({
		identity,
		request,
		requestContext,
	}: Parameters<
		NonNullable<
			NativeCapabilityInvocationRouteDependenciesV1["lookupWithIdentity"]
		>
	>[0]) {
		const currentAuthority = async () => {
			const current = await requestContext.revalidate(identity);
			const decision = await conversationAuthorization.authorize(current, {
				schemaVersion: 1,
				operation: "native-capability.invoke",
				conversationId: request.conversationId,
			});
			if (decision.outcome === "unavailable")
				throw new Error("Native capability authorization unavailable");
			if (decision.outcome !== "allowed") return null;
			requestContext.confirmPolicy(decision.authority, request.conversationId);
			return decision.authority;
		};
		const initialAuthority = await currentAuthority();
		if (!initialAuthority)
			return {
				replay: { outcome: "denied" as const },
				initialAuthority,
				currentAuthority,
			};
		const readReplay = (authority: typeof initialAuthority) =>
			request.schemaVersion === 3
				? conversationTransaction.readNativeCapabilityV6Replay(
						request,
						authority,
					)
				: conversationTransaction.readNativeCapabilityReplay(
						request,
						authority,
					);
		const replay = await readReplay(initialAuthority);
		if (replay) {
			if (replay.outcome === "replayed") {
				requestContext.beforeDelivery(async () => {
					const authority = await currentAuthority();
					if (!authority)
						throw new Error("Native replay authorization unavailable");
					const current = await readReplay(authority);
					if (
						current?.outcome !== "replayed" ||
						!isDeepStrictEqual(current.plan, replay.plan)
					)
						throw new Error("Native replay scope changed");
				});
			}
			return { replay, initialAuthority, currentAuthority };
		}
		return { replay: null, initialAuthority, currentAuthority };
	}
	const assembledNativeCapabilityInvocation:
		| NativeCapabilityInvocationRouteDependenciesV1
		| undefined =
		input.nativeCapabilityInvocation ??
		(nativeCapabilityMetadata || createDefaultNativeCapabilityMetadata
			? {
					identity: input.identity,
					buildRequest: async ({ conversationId, body }) => ({
						...body,
						conversationId,
					}),
					lookupWithIdentity: async (input) =>
						(await lookupNativeInvocation(input)).replay ?? {
							outcome: "unknown" as const,
						},
					admitWithIdentity: async ({ identity, request, requestContext }) => {
						if (request.schemaVersion === 3) {
							const { replay, initialAuthority, currentAuthority } =
								await lookupNativeInvocation({
									identity,
									request,
									requestContext,
								});
							if (replay) return replay;
							if (!initialAuthority) return { outcome: "denied" as const };
							const first =
								await conversationTransaction.readNativeCapabilityV6Authorization(
									{
										authority: initialAuthority,
										conversationId: request.conversationId,
									},
								);
							if (!first) return { outcome: "denied" as const };
							const projection = await assembledNativeMetadata?.reader.read(
								identity,
								request.conversationId,
								first.metadataExecutionId,
								"commands",
								requestContext,
								2,
							);
							if (!projection) return { outcome: "unavailable" as const };
							const commands =
								NativeMetadataCommandsProjectionV2Schema.safeParse(projection);
							if (!commands.success) return { outcome: "unsupported" as const };
							const capability = commands.data.capabilities.find(
								(entry) => entry.id === request.capabilityId,
							);
							if (
								!capability ||
								commands.data.revision !== request.directoryRevision
							)
								return { outcome: "stale" as const };
							if (capability.effect !== "state_changing")
								return { outcome: "unsupported" as const };
							const refreshedAuthority = await currentAuthority();
							if (!refreshedAuthority) return { outcome: "denied" as const };
							const refreshed =
								await conversationTransaction.readNativeCapabilityV6Authorization(
									{
										authority: refreshedAuthority,
										conversationId: request.conversationId,
									},
								);
							if (!refreshed) return { outcome: "denied" as const };
							if (
								refreshed.configVersion !== first.configVersion ||
								refreshed.modelConfigurationRevision !==
									first.modelConfigurationRevision
							)
								return { outcome: "stale" as const };

							const executionId = randomUUID();
							const runtimeRequest = {
								schemaVersion: 6 as const,
								requestId: request.requestId,
								traceId: request.traceId,
								principal: first.authority.principal,
								executionSource: first.executionSource,
								channelId: first.authority.channelId,
								agentId: first.authority.agentId,
								conversationId: request.conversationId,
								executionId,
								turnId: randomUUID(),
								sessionGeneration: first.sessionGeneration,
								hostSessionRef: first.hostSessionRef,
								operation: {
									kind: "execution" as const,
									id: executionId,
									deliveryFence: 1,
									executionDeliveryFence: 1,
								},
								keyBinding: first.keyBinding,
								capabilityId: request.capabilityId,
								capabilityKind: "command" as const,
								directoryRevision: request.directoryRevision,
								parameters: request.parameters,
								parametersDigest: createHash("sha256")
									.update(request.parameters, "utf8")
									.digest("hex"),
								capabilitySourceVersion: capability.source.version,
								selection: request.selection,
								configVersion: first.configVersion,
							};
							const useCase = createNativeCapabilityAdmissionUseCaseV6({
								authorization: {
									authorize: async (
										_request,
										readAuthorization?: NativeCapabilityAdmissionV6AuthorizationReader,
									) => {
										const authority = await currentAuthority();
										if (!authority) return { outcome: "denied" as const };
										const read =
											readAuthorization ??
											conversationTransaction.readNativeCapabilityV6Authorization;
										const next = await read({
											authority,
											conversationId: request.conversationId,
										});
										if (!next) return { outcome: "denied" as const };
										if (next.configVersion !== first.configVersion)
											return { outcome: "denied" as const };
										// Check the original browser session again after the awaited Store checks.
										if (readAuthorization)
											await requestContext.revalidate(identity);
										return {
											outcome: "allowed" as const,
											authority: next.authority,
											taskAuthority: next.taskAuthority,
											modelConfigurationRevision:
												next.modelConfigurationRevision,
											keyBinding: next.keyBinding,
										};
									},
								},
								transaction: conversationTransaction,
							});
							return useCase.admit(runtimeRequest, request, {
								name: capability.name,
								source: capability.source.name,
							});
						}
						const metadata =
							nativeCapabilityMetadata ??
							createDefaultNativeCapabilityMetadata?.(identity, requestContext);
						if (!metadata)
							throw new Error("Native capability metadata unavailable");
						const admission = createNativeCapabilityAdmissionUseCaseV1({
							observe: requestContext.observeAdmission,
							authorization: {
								async authorize(authorizationRequest) {
									const currentIdentity =
										await requestContext.revalidate(identity);
									const decision = await requestContext.run(() =>
										conversationAuthorization.authorize(
											currentIdentity,
											authorizationRequest,
										),
									);
									if (decision.outcome === "allowed")
										requestContext.confirmPolicy(
											decision.authority,
											request.conversationId,
										);
									await requestContext.revalidate(identity);
									return decision.outcome === "allowed"
										? decision
										: { outcome: "denied" as const };
								},
							},
							metadata,
							transaction: conversationTransaction,
							...(input.files
								? {
										inputLimits: {
											async read({
												actorId,
												agentId,
												channelId,
												conversationId,
											}) {
												if (actorId !== identity.userId) return null;
												const declarations =
													await readCurrentFileLimitDeclarations(
														identity,
														{
															actorId,
															agentId,
															channelId,
															conversationId,
														},
														"attachment",
													);
												return declarations
													? resolveFileLimitsV1(declarations, new Date())
													: null;
											},
										},
									}
								: {}),
						});
						return admission.admit(request);
					},
				}
			: undefined);
	const browserCommandAdmission =
		input.browserCommands ??
		createPostgresBrowserCommandAdmissionV1({
			databaseUrl: input.databaseUrl,
			candidateAdmission: input.candidateAdmission,
			authorization: conversationAuthorization,
		});
	const browserCommandStore =
		input.browserCommands === undefined
			? (
					browserCommandAdmission as ReturnType<
						typeof createPostgresBrowserCommandAdmissionV1
					>
				).store
			: undefined;
	// File-limit declarations are an independent management surface persisted in
	// the Platform DB; only the data-plane `files` adapter depends on the
	// deployment's file configuration (PR-Agent review, #3063).
	const fileLimitStore = new PostgresFileLimitDeclarationStoreV1(
		input.databaseUrl,
	);
	let readFileLimits:
		| ReturnType<typeof assemblePlatformFilesV1>["readLimits"]
		| undefined;
	async function authorizeFileLimitDeclaration(
		identity: IdentityContext,
		subject: FileLimitDeclarationSubjectV1,
	): Promise<boolean> {
		if (subject.scope === "deployment")
			return identity.roles.includes("system_admin");
		const configuration = await configurationQuery.read({
			agentId: subject.agentId,
			actorId: identity.userId,
			organizationIds: identity.organizationIds,
			isAdministrator: identity.roles.includes("system_admin"),
			intent: "manage",
		});
		return configuration.outcome === "found";
	}
	const fileLimits = fileLimitStore
		? {
				identity: input.identity,
				read: (
					identity: IdentityContext,
					subject: FileLimitDeclarationSubjectV1,
				) =>
					readFileLimitDeclarationV1({
						store: fileLimitStore,
						subject,
						authorize: () => authorizeFileLimitDeclaration(identity, subject),
					}),
				write: (
					identity: IdentityContext,
					subject: FileLimitDeclarationSubjectV1,
					request: {
						readonly declaration: unknown;
						readonly expectedRevision: number | null;
						readonly idempotencyKey: string;
					},
				) =>
					writeFileLimitDeclarationV1({
						store: fileLimitStore,
						subject,
						declaration: request.declaration,
						expectedRevision: request.expectedRevision,
						idempotencyKey: request.idempotencyKey,
						actorId: identity.userId,
						now: new Date(),
						authorize: () => authorizeFileLimitDeclaration(identity, subject),
					}),
			}
		: undefined;
	/**
	 * Current FileLimits for one already-authorized file scope. Invocation V2
	 * admission and the file data plane read the same configuration and
	 * management projections, so an attachment accepted here is checked against
	 * the same declarations the file plane enforces.
	 */
	async function readCurrentFileLimitDeclarations(
		identity: IdentityContext,
		scope: FileScopeV1,
		kind: "attachment" | "result",
	): Promise<FileLimitDeclarationsV1 | null> {
		const configuration = await configurationQuery.read({
			agentId: scope.agentId,
			actorId: identity.userId,
			organizationIds: identity.organizationIds,
			isAdministrator: identity.roles.includes("system_admin"),
			intent: "discover",
		});
		if (configuration.outcome !== "found") return null;
		const agent = await managementQuery.getAgent(
			{
				kind: "user",
				userId: identity.userId,
				organizationIds: identity.organizationIds,
			},
			scope.agentId,
		);
		if (!agent) return null;
		// 已验证的 Runtime 能力直接取自可信 capability reader（工程 Spec §15.4.1），按本次
		// 已授权的主体读取：浏览器请求是当前会话用户，执行期请求是服务端按持久执行解析的
		// actor。不经浏览器展示投影，它会按当前 HTTP 请求重新解析浏览器会话，而 Runtime 的
		// 执行期请求没有浏览器会话，附件读取与结果写入因此总被拒绝（#3307）。
		const runtime = await configurationQuery.readRuntimePresentation({
			managementView: "presentation",
			agentId: scope.agentId,
			actorId: identity.userId,
			organizationIds: identity.organizationIds,
			accountStatus: identity.accountStatus,
			isAdministrator: identity.roles.includes("system_admin"),
			expected: {
				configurationRevision: configuration.configuration.revision,
				management: agent.management,
			},
		});
		if (runtime.outcome !== "found") return null;
		if (
			(kind === "attachment"
				? runtime.capabilities?.attachments
				: runtime.capabilities?.resultFiles) !== true
		)
			return null;
		if (!readFileLimits) return null;
		const revision = configuration.configuration.revision;
		const declared = await readFileLimits({
			agentId: scope.agentId,
			channelId: scope.channelId,
			configurationRevision: revision,
			kind,
		});
		return declared?.configurationRevision === revision
			? declared.declarations
			: null;
	}
	const files = input.files
		? assemblePlatformFilesV1({
				evaluationFileCurrent: evaluationTaskAuthority?.fileCurrent.bind(
					evaluationTaskAuthority,
				),
				evaluationCurrent: evaluationTaskAuthority?.conversationCurrent.bind(
					evaluationTaskAuthority,
				),
				databaseUrl: input.databaseUrl,
				deployment: input.files,
				identity: input.identity,
				conversationAuthorization,
				limitDeclarations: fileLimitStore,
				// 与会话查询共用同一 Platform DB 读取（#3276）；连接池独立于文件 Store。
				sandboxCredentials: conversationQuery,
				async readCurrentLimits(identity, scope, kind) {
					return readCurrentFileLimitDeclarations(identity, scope, kind);
				},
			})
		: undefined;
	readFileLimits = files?.readLimits;
	const operations = input.operations
		? new PostgresOperationsResourceStoreV2({
				databaseUrl: input.databaseUrl,
				scope: input.operations.scope,
				workloadNamespaceRef: input.operations.workloadNamespaceRef,
				alertThresholds: input.operations.alerts,
			})
		: undefined;
	const operationsTasks = input.operations
		? new PostgresOperationsTaskStoreV2(
				input.databaseUrl,
				input.operations.scope,
			)
		: undefined;

	const registrationOwnerStore =
		input.connectionRegistrationOwnerRead && ownerPolicy
			? new PostgresConnectionConsumerRegistrationStoreV1({
					databaseUrl: input.databaseUrl,
					policy: ownerPolicy,
				})
			: undefined;
	const registrationOwnerReader =
		registrationOwnerStore &&
		input.connectionRegistrationOwnerRead &&
		ownerPolicy
			? {
					credentialHash: input.connectionRegistrationOwnerRead.credentialHash,
					read: createConnectionRegistrationOwnerReaderV1({
						policy: ownerPolicy,
						directorySource:
							input.connectionRegistrationOwnerRead.directorySource,
						readIdentity: input.connectionRegistrationOwnerRead.readIdentity,
						readFacts: (source, agent, signal) =>
							registrationOwnerStore.ownerFacts(source, agent, signal),
					}),
				}
			: undefined;
	const dependencies: PlatformAppDependencies = {
		...(registrationOwnerReader
			? { connectionRegistrationOwnerReader: registrationOwnerReader }
			: {}),
		...(externalStore && input.externalServiceEncryptor
			? {
					externalServices: {
						store: externalStore,
						encryptor: input.externalServiceEncryptor,
					},
				}
			: {}),
		...(input.operations?.dashboardUrl
			? { dashboardUrl: input.operations.dashboardUrl }
			: {}),
		...(operationsTasks ? { operationsTasks } : {}),
		...(operations && input.operations
			? {
					operations: createOperationsQueryV2({
						store: operations,
						configuration: input.operations,
					}),
				}
			: {}),
		...(input.workspaceSnapshots || workspaceSnapshotService
			? {
					workspaceSnapshots:
						input.workspaceSnapshots ?? workspaceSnapshotService,
				}
			: {}),
		...(installationStore &&
		installationCallbackTarget &&
		input.connectionInstallation
			? {
					connectionInstallations: {
						identity: input.identity,
						publicOrigin: input.connectionInstallation.publicOrigin,
						callbackEnabled: () =>
							input.connectionInstallationCallback !== undefined,
						installation: createConnectionInstallationAuthorizationV1({
							store: installationStore,
						}),
					},
				}
			: {}),
		...(installationStore &&
		installationCallbackTarget &&
		input.connectionInstallation &&
		input.connectionInstallationCallback
			? {
					connectionInstallationCallback: {
						publicOrigin: input.connectionInstallation.publicOrigin,
						callbackUrl: installationCallbackTarget.callbackUrl,
						issuer: installationCallbackTarget.issuer,
						configuration: installationCallbackConfiguration,
						installation: createConnectionInstallationAuthorizationV1({
							store: installationStore,
						}),
						forward: input.connectionInstallationCallback.forward,
						isTrustedProxyRequest:
							input.connectionInstallationCallback.isTrustedProxyRequest,
					},
				}
			: {}),
		tasks,
		unknownStopOperations: {
			identity: input.identity,
			resolveTimedOutUnknownStop: (request) =>
				taskAuthorization.resolveTimedOutUnknownStop(request),
		},
		...(principalPinStore
			? {
					connectionPrincipalPins: {
						identity: input.identity,
						pins: createConnectionPrincipalPinAdministrationV1({
							store: principalPinStore,
							historicalRevocation: input.connectionHistoricalRevocation,
							resolveCurrentOperator: (userId) =>
								resolveCurrentMaterialGrantActor(
									input.identity,
									userId,
									randomUUID(),
								),
						}),
					},
				}
			: {}),
		...(agentApiCreation
			? {
					agentApiCreation: {
						create: agentApiCreation.create,
						recordRefusal: (request) =>
							managementTransaction.recordApiManagementRefusal(request),
					},
				}
			: {}),
		...(personalRelayKeys
			? {
					personalRelayKeys: {
						identity: input.identity,
						keys: personalRelayKeys,
					},
				}
			: {}),
		...(connectionAssociations
			? {
					agentConnectionAssociations: {
						identity: input.identity,
						associations: connectionAssociations,
					},
				}
			: {}),
		maintenanceTerminalAccess: {
			transport: maintenanceTransport,
			ssh: maintenanceSsh,
			readDirectory: (scope) => maintenanceDirectory(scope),
			identity: input.identity,
			readAccess: (scope) =>
				configurationQuery.readMaintenanceTerminalAccess(scope),
		},
		...(agentDefaultRelayKeys
			? {
					agentDefaultRelayKeys: {
						identity: input.identity,
						keys: agentDefaultRelayKeys,
						...(input.readModelDisplayNames
							? { readModelDisplayNames: input.readModelDisplayNames }
							: {}),
						...(savedKeyCandidatesTransport
							? { savedCandidates: savedKeyCandidatesTransport }
							: {}),
					},
				}
			: {}),
		...(wecomReceipts
			? {
					wecomReceipts: {
						...wecomReceipts.dependencies,
						identity: input.identity,
					},
				}
			: {}),
		...(wecomSetup
			? {
					wecomSetup: {
						identity: input.identity,
						setup: wecomSetup.setup,
						...(wecomSetup.botQr ? { botQr: wecomSetup.botQr } : {}),
					},
					...(input.wecomApplicationSetup
						? {
								wecomApplicationSetup: {
									identity: input.identity,
									setup: wecomSetup.setup,
									callbackUrl: wecomSetup.callbackUrl,
								},
							}
						: {}),
				}
			: {}),
		...(wecom
			? { wecom: { ...wecom.dependencies, identity: input.identity } }
			: {}),
		requestScope: input.requestScope,
		...(files ? { files: files.dependencies } : {}),
		...(fileLimits ? { fileLimits } : {}),
		agentApplicationGrants: {
			identity: input.identity,
			change: (command, grantType) =>
				managementTransaction.changeApplicationGrant(command, grantType),
			recordRefusal: (request) =>
				managementTransaction.recordApiManagementRefusal(request),
		},
		agentUserUseGrants: {
			identity: input.identity,
			grant: (command) => managementTransaction.grantUserApiUse(command),
			revoke: (command) => managementTransaction.revokeUserApiUse(command),
			recordRefusal: (request) =>
				managementTransaction.recordApiManagementRefusal(request),
		},
		agentUserManageGrants: {
			identity: input.identity,
			grant: (command) => managementTransaction.grantUserApiManage(command),
			revoke: (command) => managementTransaction.revokeUserApiManage(command),
			recordRefusal: (request) =>
				managementTransaction.recordApiManagementRefusal(request),
		},
		agentApiLifecycle: {
			lifecycle: createAgentApiLifecycleV1(managementTransaction),
			readState: (request, material) =>
				managementTransaction.readApiState(request, material),
			recordRefusal: (request) =>
				managementTransaction.recordApiManagementRefusal(request),
		},
		management: {
			identity: input.identity,
			foundation,
			applicationModelCandidates: createApplicationModelCandidatesUseCaseV1({
				...admissions,
				...(agentDefaultRelayKeyPorts
					? { defaultRelayKey: agentDefaultRelayKeyPorts }
					: {}),
			}),
			revision,
			management,
			configuration,
			query: managementQuery,
			allocateApplicationIds: input.allocateApplicationIds,
			prepareSecretReplacements: input.prepareApplicationSecrets,
			readApplicationProjection: projections.readApplicationProjection,
			readApplicationProjectionV2: projections.readApplicationProjectionV2,
			readAgentProjection: projections.readManagementAgentProjection,
			readAgentProjectionV2: projections.readManagementAgentProjectionV2,
			readAgentDetailProjection: projections.readAgentDetailProjection,
			readWorkloadFailureReason: (agentId) =>
				managementQuery.getWorkloadFailureReason(agentId),
			personalApiAgentRead,
			readApiAgentProjection: projections.readApiAgentProjection,
			readApiAgentProjectionV2: projections.readApiAgentProjectionV2,
			...(input.agentDefaultRelayKeys ? { enforceDefaultRelayKey: true } : {}),
		},
		configuration: {
			identity: input.identity,
			configuration,
			configurationQuery,
			prepareSecretReplacements: input.prepareConfigurationSecrets,
			readAgentProjection: projections.readConfigurationAgentProjection,
			readAgentProjectionV2: projections.readConfigurationAgentProjectionV2,
			...(savedKeyCandidatesTransport
				? { savedKeyCandidates: savedKeyCandidatesTransport }
				: {}),
		},
		applications: { identity: input.identity, applications },
		evaluationAnalysis:
			evaluationAnalysis && evaluationFeedback && evaluationScoring
				? {
						identity: input.identity,
						analysis: evaluationAnalysis,
						feedback: evaluationFeedback,
						scoring: evaluationScoring,
					}
				: undefined,
		evaluationExperiments:
			evaluationOptions &&
			evaluationExperiments &&
			evaluationScoring &&
			evaluationStore
				? {
						identity: input.identity,
						experiments: createEvaluationExperimentsV1({
							data: createEvaluationDataV1({
								store: evaluationStore,
								loadPolicy: evaluationOptions.loadDataPolicy,
								storage: evaluationOptions.storage,
							}),
							loadPolicy: evaluationOptions.loadExperimentPolicy,
							transaction: evaluationExperiments,
						}),
						scoring: evaluationScoring,
					}
				: undefined,
		evaluation:
			input.evaluation && evaluationStore
				? {
						identity: input.identity,
						service: createEvaluationDataV1({
							store: evaluationStore,
							loadPolicy: input.evaluation.loadPolicy,
							storage: input.evaluation.storage,
						}),
					}
				: undefined,
		applicationCredentialMaterialDelivery: {
			identity: input.identity,
			delivery: applicationCredentialMaterialDelivery,
		},
		applicationApiCredentials: {
			identity: input.identity,
			issuer: applicationApiCredentials,
			management: createApplicationApiCredentialManagementV1({
				store: applicationApiCredentialStore,
				userDirectory: {
					resolveUser: (userId) =>
						resolveCurrentTaskUser(input.identity, userId, randomUUID()),
				},
			}),
		},
		applicationMaterialGrants: {
			identity: input.identity,
			grants: applicationMaterialGrants,
		},
		personalApiCredentials: {
			identity: input.identity,
			credentials: personalApiCredentials,
		},
		...(input.deploymentConfiguration === undefined
			? {}
			: { deploymentConfiguration: input.deploymentConfiguration }),
		...(input.browserHandoffWorker
			? {
					browserHandoffPage: createBrowserHandoffPageClient(
						input.browserHandoffWorker,
					),
				}
			: {}),
		conversation: {
			identity: input.identity,
			authorization: conversationAuthorization,
			browserCommands: browserCommandAdmission,
			...(modelSelection ? { modelSelection } : {}),
			commands: (identity) =>
				createConversationExecutionUseCaseV1(
					{
						transaction: conversationTransaction,
						authorization: {
							async authorize(request, options) {
								const decision = await conversationAuthorization.authorize(
									identity,
									request,
									"web",
									options?.revalidateOriginalTurnArchive,
								);
								return decision.outcome === "unavailable" ||
									decision.outcome === "revoked"
									? { outcome: "denied" }
									: decision;
							},
						},
					},
					// Web 排队与任务 API 共用 Agent 等待容量（工程 Spec §12.5）。
					{
						maximumWaitingTasksPerAgent:
							input.taskAdmissionPolicy.maximumWaitingTasksPerAgent,
					},
				),
			query: conversationQuery,
			runtimeEvidence: runtimeSafetyEvidence,
			eventWake: conversationEventWake,
			recent: createRecentPersonalConversationsUseCaseV1({
				query: conversationQuery,
				resolveCurrentUser: (actorId) =>
					resolveCurrentTaskUser(input.identity, actorId, randomUUID()),
			}),
		},
		...(assembledNativeMetadata
			? {
					nativeMetadata: {
						identity: input.identity,
						reader: assembledNativeMetadata.reader,
					},
				}
			: {}),
		...(assembledNativeMetadataCurrent
			? { nativeMetadataCurrent: assembledNativeMetadataCurrent }
			: {}),
		...(assembledNativeCapabilityInvocation
			? { nativeCapabilityInvocation: assembledNativeCapabilityInvocation }
			: {}),
		sessionAudit: {
			identity: input.identity,
			audit: auditQuery,
			...(input.connectionCapability
				? { connectionCapability: input.connectionCapability }
				: {}),
		},
		...(customAgentGateway ? { customAgentGateway } : {}),
		scopedAudit: { identity: input.identity, audit: scopedAuditQuery },
		skillHubRead: skillHubRead.dependencies,
		skillHubInstallations: skillHubRead.installationDependencies,
		skillHubInstallationList: skillHubRead.installationListDependencies,
		skillHubPublication: skillHubRead.publicationDependencies,
		skillHubReview: skillHubRead.reviewDependencies,
		skillHubVersionDetail: skillHubRead.versionDetailDependencies,
		skillHubAgentBindings: {
			identity: input.identity,
			bind: async (request) =>
				skillHubBinding.bind(
					{
						schemaVersion: 1,
						agentId: request.agentId,
						agentVersion: request.agentVersion,
						expectedConfigurationRevision:
							request.expectedConfigurationRevision,
						idempotencyKey: request.idempotencyKey,
						requestId: request.requestId,
						traceId: request.traceId,
						bindings: request.bindings as never,
					},
					{
						schemaVersion: 1,
						actorId: request.actorId,
						rawRequestDigest: request.rawRequestDigest,
					},
				),
			read: (request) =>
				skillHubBinding.read({
					schemaVersion: 1,
					agentId: request.agentId,
					agentVersion: request.agentVersion,
					actorId: request.actorId,
					requestId: request.requestId,
					traceId: request.traceId,
				}),
			currentVersion: (request) =>
				skillHubBinding.currentVersion({
					schemaVersion: 1,
					agentId: request.agentId,
					actorId: request.actorId,
					requestId: request.requestId,
					traceId: request.traceId,
				}),
		} satisfies SkillHubAgentBindingRoutesDependenciesV1,
		skillHubProjects: skillHubRead.projectDependencies,
		skillHubProjectContent: skillHubRead.projectContentDependencies,
		...(skillHubRead.importDependencies
			? { skillHubImport: skillHubRead.importDependencies }
			: {}),
		...(input.directory ? { directory: input.directory } : {}),
		...(input.userGovernance
			? {
					userGovernance: {
						identity: input.identity,
						users: input.userGovernance,
					},
				}
			: {}),
	};
	const adapters = [
		...(snapshotStore ? [snapshotStore] : []),
		...(wecomReceipts ? [wecomReceipts] : []),
		...(wecomSetup ? [wecomSetup] : []),
		...(wecom ? [wecom] : []),
		...(files ? [files] : []),
		...(fileLimitStore ? [fileLimitStore] : []),
		foundationTransaction,
		revisionTransaction,
		managementTransaction,
		managementQuery,
		configurationTransaction,
		configurationQuery,
		conversationTransaction,
		conversationQuery,
		runtimeSafetyEvidence,
		conversationWakeups,
		auditQuery,
		scopedAuditQuery,
		taskAuthorization,
		personalApiCredentialStore,
		applicationRegistrationStore,
		applicationMaterialGrantStore,
		skillHubRead,
		skillHubBindingAdmission,
		applicationApiCredentialStore,
		applicationCredentialMaterialStore,
		...(evaluationStore ? [evaluationStore] : []),
		...(evaluationExperiments ? [evaluationExperiments] : []),
		...(evaluationScoring ? [evaluationScoring] : []),
		...(evaluationAnalysis ? [evaluationAnalysis] : []),
		...(evaluationFeedback ? [evaluationFeedback] : []),
		...(evaluationTaskAuthority ? [evaluationTaskAuthority] : []),
		...(input.evaluation?.close ? [{ close: input.evaluation.close }] : []),
		...(installationStore ? [installationStore] : []),
		...(principalPinStore ? [principalPinStore] : []),
		...(browserCommandStore ? [browserCommandStore] : []),
		...(personalRelayKeyStore ? [personalRelayKeyStore] : []),
		...(connectionAssociationStore ? [connectionAssociationStore] : []),
		...(registrationOwnerStore ? [registrationOwnerStore] : []),
		...(input.userGovernance ? [input.userGovernance] : []),
		...(agentDefaultRelayKeyStore ? [agentDefaultRelayKeyStore] : []),
	];
	const snapshotDeployment = input.workspaceSnapshotDeployment;
	const snapshotGc = snapshotDeployment?.gc
		? startWorkspaceSnapshotGcV1({
				databaseUrl: input.databaseUrl,
				storage: snapshotDeployment.storage,
				policy: snapshotDeployment.gc,
			})
		: undefined;
	if (externalStore) adapters.push(externalStore);
	if (snapshotGc) adapters.push(snapshotGc);
	if (operations) adapters.push(operations);
	if (operationsTasks) adapters.push(operationsTasks);
	return {
		dependencies,
		sessionComputeRecovery: conversationTransaction.sessionComputeRecovery,
		readOrdinaryDeploymentState: (signal) =>
			conversationTransaction.readOrdinaryDeploymentState(signal),
		readWorkerNetworkMounts: (namespaceUid, signal) =>
			conversationTransaction.readWorkerNetworkMounts(namespaceUid, signal),
		readOrdinaryWorkerCapacity: (namespaceUid, revision, replicas, signal) =>
			conversationTransaction.readOrdinaryWorkerCapacity(
				namespaceUid,
				revision,
				replicas,
				signal,
			),
		readResourceSnapshot: (signal) =>
			conversationQuery.readResourceSnapshot(signal),
		async close() {
			nativeMetadataRequestRegistry?.clear();
			let failed = false;
			for (const adapter of adapters.toReversed()) {
				try {
					await adapter.close();
				} catch {
					failed = true;
				}
			}
			if (failed) {
				throw new Error("Platform API dependencies did not close cleanly");
			}
		},
	};
}

import type { RuntimeOAuthConfigurationV1 } from "@agent-infra/contracts/runtime";
import {
	createConnectionInstallationAuthorizationV1,
	createConnectionPrincipalPinAdministrationV1,
} from "@agent-infra/platform-core";
import {
	PostgresConnectionInstallationAuthorizationTransactionV1,
	PostgresConnectionPrincipalPinAdministrationV1,
	PostgresOperationsResourceStoreV2,
} from "@agent-infra/platform-store";
import { createOperationsQueryV2 } from "./operations-query.js";
