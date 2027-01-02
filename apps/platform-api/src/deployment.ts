import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AgentResourceProfileProjectionV1Schema } from "@agent-infra/contracts/pilot";
import { OciImageReferenceV1Schema } from "@agent-infra/contracts/workload";
import {
	type AgentDefaultRelayKeyEndpointPolicyV1,
	type ClaudePaseoCandidateBindingV1,
	createDeploymentModelDisplayNamesV1,
	resolveClaudePaseoCandidateModelBindingV1,
} from "@agent-infra/model-catalog";
import {
	type AgentConfigurationAuthorityContextV1,
	type AgentConfigurationUseCaseDependenciesV1,
	type AgentDefaultRelayKeyBindingV1,
	captureAgentApiCreatePrincipalsV1,
	captureConnectionConsumerRegistrationPolicyV1,
	connectionServiceCredentialSecretInputV1,
	isSkillHubAgentVersionV1,
	PersonalRelayKeyErrorV1,
} from "@agent-infra/platform-core";
import {
	PostgresAgentConfigurationQueryV1,
	PostgresPlatformUserDisablesV1,
} from "@agent-infra/platform-store";
import {
	createRelayKeyEncryptorV1,
	createSecretEncryptorV1,
} from "@agent-infra/secret-store";
import { createAgentDefaultRelayKeyCandidatesV1 } from "./agent-default-relay-key-validation.js";
import type { PlatformApiAssemblyInput } from "./assembly.js";
import { createConnectionAssociationVerifierV1 } from "./connection-association-verifier.js";
import {
	createConnectionCapability,
	createConnectionSystemAccessCapability,
} from "./connection-consumer-profile.js";
import { createConnectionHistoricalRevocationV1 } from "./connection-historical-revocation.js";
import {
	createDeploymentAdmissionsV1,
	createDeploymentConfigurationProjectionV2,
	type DeploymentAdmissionInputV1,
	type ReadCommittedModelBindingV1,
} from "./deployment-admissions.js";
import { createDeploymentAuthorizationAdmission } from "./deployment-authorization.js";
import {
	allocateDeploymentApplicationIds,
	createDeploymentIdentityScope,
} from "./deployment-identity.js";
import { createDeploymentPresentation } from "./deployment-presentation.js";
import { createDeploymentSecretPreparation } from "./deployment-secrets.js";
import { HttpProtocolError } from "./http/common.js";
import type {
	ConversationBrowserCommandPortV1,
	ConversationModelSelectionReaderV1,
} from "./http/conversation-routes.js";
import type { DirectoryRouteDependencies } from "./http/directory-routes.js";
import type { IdentityAdapter } from "./http/identity.js";
import { createPersonalRelayKeyValidatorV1 } from "./relay-key-validation.js";
import type { RuntimeNativeMetadataRequestRegistryV1 } from "./runtime-native-metadata-current.js";
import {
	createRuntimeNativeMetadataWorkerReaderV1,
	type RuntimeNativeMetadataWorkerGatewayV1,
} from "./runtime-native-metadata-reader.js";
import { createPlatformWorkerNativeMetadataGatewayClientV1 } from "./runtime-native-metadata-worker-client.js";
import type { SkillHubProviderImportDeploymentV1 } from "./skill-hub-read-assembly.js";

type CustomAgentGatewayRouteInput = NonNullable<
	PlatformApiAssemblyInput["customAgentGateway"]
>;

/** Deployment-owned Gateway inputs; the production IdentityAdapter is bound by this module. */
export type ProductionCustomAgentGatewayInputV1 = Omit<
	CustomAgentGatewayRouteInput,
	"identity" | "authorizeAgent"
>;

const productionRelayKeyPolicyFields = [
	"agentDefaultRelayKeyPolicy",
	"personalRelayKeyValidation",
] as const;

export type ProductionRelayKeyPolicyFieldV1 =
	(typeof productionRelayKeyPolicyFields)[number];

/** Inspect the reviewed Relay Key policy exports without retaining values. */
export function inspectProductionRelayKeyPolicyV1(input: {
	readonly agentDefaultRelayKeyPolicy?: ProductionPlatformApiInputV1["agentDefaultRelayKeyPolicy"];
	readonly personalRelayKeyValidation?: ProductionPlatformApiInputV1["personalRelayKeyValidation"];
}): { readonly missing: readonly ProductionRelayKeyPolicyFieldV1[] } {
	const missing = productionRelayKeyPolicyFields.filter(
		(field) => input[field] === undefined || input[field] === null,
	);
	return { missing };
}

export interface ProductionPlatformApiInputV1
	extends Omit<
		DeploymentAdmissionInputV1,
		"currentIdentity" | "currentApiPrincipal"
	> {
	readonly readDeploymentBrowsers?: import("@agent-infra/model-catalog").ReadDeploymentBrowsers;
	/** Model reads on the committed single-Agent source, bound by the installed manual release. */
	readonly committedModelBinding?: ReadCommittedModelBindingV1;
	readonly claudePaseoCandidate?: ClaudePaseoCandidateBindingV1;
	readonly candidateAdmission?: PlatformApiAssemblyInput["candidateAdmission"];
	readonly candidateAgentId?: string;
	/** Deployment-owned operations configuration for the administrator resource projection. */
	readonly operations?: PlatformApiAssemblyInput["operations"];
	/** Trusted deployment-owned reserve policy; never populated from an HTTP request. */
	readonly sessionSandboxReserves?: PlatformApiAssemblyInput["sessionSandboxReserves"];
	readonly sdkSessionWriteApprovals?: readonly import("@agent-infra/model-catalog").SdkSessionWriteApprovalV1[];
	readonly codexWorkspaceSummary?: PlatformApiAssemblyInput["codexWorkspaceSummary"];
	readonly workspaceCheckpointProfile?: PlatformApiAssemblyInput["workspaceCheckpointProfile"];
	readonly agentApiCreation?: {
		readonly allowedPrincipals: NonNullable<
			PlatformApiAssemblyInput["agentApiCreation"]
		>["allowedPrincipals"];
		readonly keylessModelAdmission?: AgentConfigurationUseCaseDependenciesV1["keylessModelAdmission"];
		readonly candidates?: NonNullable<
			NonNullable<
				PlatformApiAssemblyInput["agentApiCreation"]
			>["defaultRelayKey"]
		>["candidates"];
		/** 与 `candidates` 成对提供的保存时真实验证（ADR-0029）；只给其一时标准模板 API 创建失败关闭。 */
		readonly verify?: NonNullable<
			NonNullable<
				PlatformApiAssemblyInput["agentApiCreation"]
			>["defaultRelayKey"]
		>["verify"];
	};
	readonly connectionConsumerProfile?: unknown;
	/** Approved one-time system access (Spec §13.5.7); exclusive with the legacy profile. */
	readonly connectionSystemAccess?: unknown;
	readonly connectionSystemAccessApproval?: unknown;
	readonly connectionConsumerRegistration?: PlatformApiAssemblyInput["connectionConsumerRegistration"];
	readonly connectionRegistrationOwnerRead?: PlatformApiAssemblyInput["connectionRegistrationOwnerRead"];
	readonly connectionHistoricalRevocation?: unknown;
	/** Server-resolved Connection Web console path; separate from the MCP endpoint. */
	readonly connectionWebPath?: unknown;
	readonly connectionInstallation?: Omit<
		NonNullable<PlatformApiAssemblyInput["connectionInstallation"]>,
		"profile" | "approval"
	>;
	/** Deployment-owned protected callback forwarder; absent keeps OAuth unavailable. */
	readonly connectionInstallationCallback?: PlatformApiAssemblyInput["connectionInstallationCallback"];
	/**
	 * #4199 C2: the §13.5.1 exception route policy, set only by the deployment entry
	 * from `resolveConnectionManualInstallationDeploymentV1`. It is used only with the
	 * same approved system access and never alongside a static installation.
	 */
	readonly connectionManualInstallation?: {
		readonly publicOrigin: string;
		readonly policy: import("@agent-infra/platform-store").ConnectionManualInstallationPolicyInputV1;
	};
	/** Deployment-owned recipient for one-time application credential material. */
	readonly applicationCredentialDelivery?: PlatformApiAssemblyInput["applicationCredentialDelivery"];
	readonly applicationCredentialMaterialDelivery?: PlatformApiAssemblyInput["applicationCredentialMaterialDelivery"];
	readonly connectionConsumerProfileApproval?: unknown;
	readonly wecom?: PlatformApiAssemblyInput["wecom"];
	readonly wecomIdentity?: PlatformApiAssemblyInput["wecomIdentity"];
	readonly wecomCredentialEncryptionKeys?: PlatformApiAssemblyInput["wecomCredentialEncryptionKeys"];
	readonly wecomApplicationSetup?: PlatformApiAssemblyInput["wecomApplicationSetup"];
	/** 部署获准的扫码授权来源（企微官方页 origin、授权地址与来源标识）；不提供时扫码入口保持不可用（#2894）。 */
	readonly wecomBotQr?: PlatformApiAssemblyInput["wecomBotQr"];
	/** Deployment-owned ObjectStorage/file authority adapter for Web and Runtime exchange. */
	readonly evaluation?: PlatformApiAssemblyInput["evaluation"];
	readonly files?: PlatformApiAssemblyInput["files"];
	/** Explicit deployment-owned snapshot store; file exchange limits remain independent. */
	readonly workspaceSnapshotDeployment?: PlatformApiAssemblyInput["workspaceSnapshotDeployment"];
	readonly databaseUrl: string;
	readonly taskAdmissionPolicy: PlatformApiAssemblyInput["taskAdmissionPolicy"];
	/** Same immutable image repository used by the Worker's resource policy. */
	readonly imageRepository: string;
	/**
	 * 可选的部署级固定 Agent Version（工程 Spec §11.6），必须与 Worker 的
	 * `skillMaterialization.agentVersion` 同值。缺失时 Skill 绑定读写不可用。
	 */
	readonly agentVersion?: string;
	/** An actual deployment identity boundary; no browser-provided identity headers. */
	readonly identity: IdentityAdapter;
	readonly userGovernance?: PostgresPlatformUserDisablesV1;
	readonly loadAuthorityContext: () => Promise<AgentConfigurationAuthorityContextV1>;
	/** Public wrapping keys only. Worker private keys belong to the Worker deployment. */
	readonly encryptionKeys: unknown;
	/** Exact existing template/image/Driver bindings for default Key validation. */
	readonly agentDefaultRelayKeyPolicy?: AgentDefaultRelayKeyEndpointPolicyV1 &
		Pick<
			Parameters<typeof createAgentDefaultRelayKeyCandidatesV1>[0],
			"templateBindings"
		>;
	/** Deployment-trusted Relay Adapter confirmation for Agent payer use rights. */
	readonly confirmAgentDefaultRelayKeyUsage?: NonNullable<
		PlatformApiAssemblyInput["agentDefaultRelayKeys"]
	>["confirmUsage"];
	/** Approved fixed billing profile and deployment-owned CA/TLS transport only. */
	readonly personalRelayKeyValidation?: Parameters<
		typeof createPersonalRelayKeyValidatorV1
	>[0];
	/** Optional use-right confirmation from a deployment-trusted Relay Adapter. */
	readonly confirmPersonalRelayKeyUsage?: NonNullable<
		PlatformApiAssemblyInput["personalRelayKeys"]
	>["confirmUsage"];
	readonly resourceProfile: Parameters<
		typeof createDeploymentPresentation
	>[0]["resourceProfile"];
	/** Nonsecret presentation metadata, separate from the strict policy catalog. */
	readonly modelDisplayMetadata?: unknown;
	readonly conversationReplayWindow?: number;
	readonly conversationReplayWindowMs?: number;
	readonly conversationEventWindow?: number;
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
	/** Optional deployment-owned authenticated native metadata reader. */
	readonly nativeMetadata?: PlatformApiAssemblyInput["nativeMetadata"];
	/** Fixed API → Worker native metadata ingress; Store scope is assembled by Platform API. */
	readonly nativeMetadataWorker?: PlatformApiAssemblyInput["nativeMetadataWorker"];
	/** Optional deployment-owned Worker current-confirmation route. */
	readonly nativeMetadataCurrent?: PlatformApiAssemblyInput["nativeMetadataCurrent"];
	readonly nativeCapabilityInvocation?: PlatformApiAssemblyInput["nativeCapabilityInvocation"];
	readonly nativeCapabilityMetadata?: PlatformApiAssemblyInput["nativeCapabilityMetadata"];
	readonly browserCommands?: ConversationBrowserCommandPortV1;
	readonly providerImport?: SkillHubProviderImportDeploymentV1;
	/** Optional deployment-owned platform identity route for custom Agents. */
	readonly customAgentGateway?: ProductionCustomAgentGatewayInputV1;
	readonly resolveCustomAgentInteractionUrl?: Parameters<
		typeof createDeploymentPresentation
	>[0]["resolveCustomAgentInteractionUrl"];
}

/**
 * Compose the production API reader from the Store scope resolver and the
 * fixed Worker gateway. The Worker remains the only proof issuer.
 */
export function createProductionNativeMetadataReaderV1(options: {
	readonly requestRegistry: RuntimeNativeMetadataRequestRegistryV1;
	readonly resolveRequest: Parameters<
		typeof createRuntimeNativeMetadataWorkerReaderV1
	>[0]["resolveRequest"];
	readonly gateway: RuntimeNativeMetadataWorkerGatewayV1;
}) {
	return createRuntimeNativeMetadataWorkerReaderV1(options);
}

/**
 * Assemble the API reader from the fixed Worker ingress with an explicit
 * resolver override. The default production assembly supplies the Store-backed
 * resolver; this helper remains for controlled deployment/test seams.
 */
export function createProductionNativeMetadataReaderFromWorkerV1(options: {
	readonly requestRegistry: RuntimeNativeMetadataRequestRegistryV1;
	readonly resolveRequest: Parameters<
		typeof createRuntimeNativeMetadataWorkerReaderV1
	>[0]["resolveRequest"];
	readonly worker: {
		readonly baseUrl: string;
		readonly serviceToken: string;
		readonly fetch?: typeof fetch;
		readonly transportTimeoutMs?: number;
	};
}) {
	return createProductionNativeMetadataReaderV1({
		requestRegistry: options.requestRegistry,
		resolveRequest: options.resolveRequest,
		gateway: createPlatformWorkerNativeMetadataGatewayClientV1(options.worker),
	});
}

export function resolveDeploymentSkillAgentVersionV1(
	configured: string | undefined,
	environment: string | undefined,
) {
	const injected = environment === "" ? undefined : environment;
	if (
		configured !== undefined &&
		injected !== undefined &&
		configured !== injected
	)
		throw new Error("PLATFORM_AGENT_VERSION_CONFIGURATION_CONFLICT");
	const value = injected ?? configured;
	if (value !== undefined && !isSkillHubAgentVersionV1(value))
		throw new Error("PLATFORM_DEPLOYMENT_CONFIGURATION_INVALID");
	return value;
}

/** Merge explicit mounted deployment ports without allowing duplicate authorities. */
export function mergeProductionPlatformApiDeploymentPortsV1(input: {
	readonly employeeWecomAuthority?: {
		identity: NonNullable<PlatformApiAssemblyInput["wecomIdentity"]>;
		directory: NonNullable<
			NonNullable<PlatformApiAssemblyInput["wecom"]>["userDirectory"]
		>;
	};
	readonly apiInput: ProductionPlatformApiInputV1;
	readonly customAgentGateway?: ProductionCustomAgentGatewayInputV1;
	readonly modelSelection?: ConversationModelSelectionReaderV1;
	readonly modelDirectory?: ProductionPlatformApiInputV1["modelDirectory"];
	readonly savedKeyCandidates?: ProductionPlatformApiInputV1["savedKeyCandidates"];
	readonly nativeMetadata?: PlatformApiAssemblyInput["nativeMetadata"];
	readonly nativeMetadataWorker?: PlatformApiAssemblyInput["nativeMetadataWorker"];
	readonly nativeMetadataCurrent?: PlatformApiAssemblyInput["nativeMetadataCurrent"];
	readonly nativeCapabilityInvocation?: PlatformApiAssemblyInput["nativeCapabilityInvocation"];
	readonly nativeCapabilityMetadata?: PlatformApiAssemblyInput["nativeCapabilityMetadata"];
	readonly browserCommands?: ConversationBrowserCommandPortV1;
	readonly providerImport?: SkillHubProviderImportDeploymentV1;
	/** Deployment-owned file data plane assembled from configuration/secret files. */
	readonly files?: ProductionPlatformApiInputV1["files"];
}): ProductionPlatformApiInputV1 {
	if (
		input.customAgentGateway !== undefined &&
		input.apiInput.customAgentGateway !== undefined
	)
		throw new Error("PLATFORM_CUSTOM_AGENT_GATEWAY_DUPLICATE");
	if (
		input.modelSelection !== undefined &&
		input.apiInput.modelSelection !== undefined
	)
		throw new Error("PLATFORM_MODEL_SELECTION_DUPLICATE");
	if (
		input.modelDirectory !== undefined &&
		input.apiInput.modelDirectory !== undefined
	)
		throw new Error("PLATFORM_MODEL_DIRECTORY_DUPLICATE");
	if (
		input.savedKeyCandidates !== undefined &&
		input.apiInput.savedKeyCandidates !== undefined
	)
		throw new Error("PLATFORM_SAVED_KEY_CANDIDATES_DUPLICATE");
	if (
		input.nativeMetadata !== undefined &&
		input.apiInput.nativeMetadata !== undefined
	)
		throw new Error("PLATFORM_NATIVE_METADATA_DUPLICATE");
	if (
		input.nativeMetadataWorker !== undefined &&
		input.apiInput.nativeMetadataWorker !== undefined
	)
		throw new Error("PLATFORM_NATIVE_METADATA_WORKER_DUPLICATE");
	if (
		input.nativeMetadataCurrent !== undefined &&
		input.apiInput.nativeMetadataCurrent !== undefined
	)
		throw new Error("PLATFORM_NATIVE_METADATA_CURRENT_DUPLICATE");
	if (
		input.nativeCapabilityInvocation !== undefined &&
		input.apiInput.nativeCapabilityInvocation !== undefined
	)
		throw new Error("PLATFORM_NATIVE_CAPABILITY_INVOCATION_DUPLICATE");
	if (
		input.nativeCapabilityMetadata !== undefined &&
		input.apiInput.nativeCapabilityMetadata !== undefined
	)
		throw new Error("PLATFORM_NATIVE_CAPABILITY_METADATA_DUPLICATE");
	if (
		input.providerImport !== undefined &&
		input.apiInput.providerImport !== undefined
	)
		throw new Error("PLATFORM_PROVIDER_IMPORT_DUPLICATE");
	if (input.files !== undefined && input.apiInput.files !== undefined)
		throw new Error("PLATFORM_FILES_DUPLICATE");
	return {
		...input.apiInput,
		...(input.employeeWecomAuthority
			? {
					wecomIdentity: input.employeeWecomAuthority.identity,
					...(input.apiInput.wecom
						? {
								wecom: {
									...input.apiInput.wecom,
									identity: input.employeeWecomAuthority.identity,
									userDirectory: input.employeeWecomAuthority.directory,
								},
							}
						: {}),
				}
			: {}),
		...(input.customAgentGateway !== undefined
			? { customAgentGateway: input.customAgentGateway }
			: {}),
		...(input.modelSelection !== undefined
			? { modelSelection: input.modelSelection }
			: {}),
		...(input.modelDirectory !== undefined
			? { modelDirectory: input.modelDirectory }
			: {}),
		...(input.savedKeyCandidates !== undefined
			? { savedKeyCandidates: input.savedKeyCandidates }
			: {}),
		...(input.nativeMetadata !== undefined
			? { nativeMetadata: input.nativeMetadata }
			: {}),
		...(input.nativeMetadataWorker !== undefined
			? { nativeMetadataWorker: input.nativeMetadataWorker }
			: {}),
		...(input.nativeMetadataCurrent !== undefined
			? { nativeMetadataCurrent: input.nativeMetadataCurrent }
			: {}),
		...(input.nativeCapabilityInvocation !== undefined
			? { nativeCapabilityInvocation: input.nativeCapabilityInvocation }
			: {}),
		...(input.nativeCapabilityMetadata !== undefined
			? { nativeCapabilityMetadata: input.nativeCapabilityMetadata }
			: {}),
		...(input.browserCommands !== undefined
			? { browserCommands: input.browserCommands }
			: {}),
		...(input.providerImport !== undefined
			? { providerImport: input.providerImport }
			: {}),
		...(input.files !== undefined ? { files: input.files } : {}),
	};
}

export function createProductionPlatformApiAssemblyInputV1(
	input: ProductionPlatformApiInputV1,
	browserHandoffWorker = input.nativeMetadataWorker,
): PlatformApiAssemblyInput {
	const committedModelBinding = input.committedModelBinding;
	if (input.modelDirectory !== undefined && input.modelSelection !== undefined)
		throw new Error("PLATFORM_MODEL_SELECTION_DUPLICATE");
	let resourceProfile: ProductionPlatformApiInputV1["resourceProfile"];
	let allowedPrincipals: NonNullable<
		PlatformApiAssemblyInput["agentApiCreation"]
	>["allowedPrincipals"];
	try {
		allowedPrincipals = captureAgentApiCreatePrincipalsV1(
			input.agentApiCreation?.allowedPrincipals,
		);
		if (
			(input.agentApiCreation?.candidates !== undefined &&
				typeof input.agentApiCreation.candidates !== "function") ||
			(input.agentApiCreation?.keylessModelAdmission !== undefined &&
				typeof input.agentApiCreation.keylessModelAdmission.admitModels !==
					"function")
		)
			throw new Error();
		OciImageReferenceV1Schema.parse(
			`${input.imageRepository}@sha256:${"0".repeat(64)}`,
		);
		if (
			input.agentVersion !== undefined &&
			!isSkillHubAgentVersionV1(input.agentVersion)
		)
			throw new Error();
		if (
			!["postgres:", "postgresql:"].includes(
				new URL(input.databaseUrl).protocol,
			) ||
			typeof input.identity?.resolve !== "function" ||
			typeof input.identity?.hydrateUsers !== "function" ||
			typeof input.loadAuthorityContext !== "function"
		)
			throw new Error();
		if (
			!Number.isSafeInteger(
				input.taskAdmissionPolicy?.maximumWaitingTasksPerAgent,
			) ||
			input.taskAdmissionPolicy.maximumWaitingTasksPerAgent < 1 ||
			!Number.isSafeInteger(input.taskAdmissionPolicy?.waitingTimeoutMs) ||
			input.taskAdmissionPolicy.waitingTimeoutMs < 1
		)
			throw new Error();
		resourceProfile = AgentResourceProfileProjectionV1Schema.parse(
			input.resourceProfile,
		);
		if (input.customAgentGateway) {
			if (
				typeof input.customAgentGateway.path !== "string" ||
				!input.customAgentGateway.path.startsWith("/") ||
				!input.customAgentGateway.path.includes("*") ||
				/[?#\s]/.test(input.customAgentGateway.path) ||
				typeof input.customAgentGateway.resolveDeployment !== "function"
			)
				throw new Error();
		}
	} catch {
		throw new Error("PLATFORM_DEPLOYMENT_CONFIGURATION_INVALID");
	}
	const identityScope = createDeploymentIdentityScope(input.identity);
	const claudePaseo = input.claudePaseoCandidate;
	const candidateModelBinding: ReadCommittedModelBindingV1 | undefined =
		claudePaseo
			? async (agentId, source) => {
					if (agentId !== claudePaseo.target.agentId) return null;
					const identity = await identityScope.currentIdentity(randomUUID());
					const { scope, target } = claudePaseo;
					if (
						!scope.userIds.includes(identity.userId) ||
						scope.validUntil <= Date.now()
					)
						throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
					const template = input.templates.find(
						(entry) => entry.templateId === "claude",
					);
					const context = template?.validationContext;
					if (
						!context ||
						context.sourceCommit !== scope.source ||
						context.clusterUid !== target.clusterUid ||
						context.namespace !== scope.namespace ||
						context.namespaceUid !== target.namespaceUid ||
						context.installationId !== target.installationId
					)
						throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
					const query = new PostgresAgentConfigurationQueryV1({
						databaseUrl: input.databaseUrl,
					});
					try {
						const current = await query.readVersionedAuthority({
							agentId,
							actorId: identity.userId,
							organizationIds: identity.organizationIds,
							isAdministrator: false,
						});
						if (
							current.outcome !== "found" ||
							!isDeepStrictEqual(source, current.configuration.source)
						)
							throw new Error("CLAUDE_PASEO_CANDIDATE_BINDING_INVALID");
						return (
							resolveClaudePaseoCandidateModelBindingV1(
								claudePaseo,
								input.agentDefaultRelayKeyPolicy?.templateBindings ?? [],
								{
									agentId,
									source,
									userId: identity.userId,
									revision: current.configuration.revision,
								},
							) ?? null
						);
					} finally {
						await query.close();
					}
				}
			: undefined;
	const readModelDisplayNames = createDeploymentModelDisplayNamesV1({
		metadata: input.modelDisplayMetadata,
		modelCatalog: { ...input.modelCatalog },
	});
	// Web 申请与 API 创建提交的是同一种默认 Relay Key（PRD 7.4）：部署没有单独提供 API 的
	// candidates 时，沿用 Web 申请的候选校验（同一 ModelCatalog、模板绑定与 billing 校验），
	// 不另设一套可见模型规则（#2759）。两项策略缺任一时仍不装配，标准模板创建保持失败关闭。
	const deploymentDefaultRelayKey =
		input.personalRelayKeyValidation && input.agentDefaultRelayKeyPolicy
			? createAgentDefaultRelayKeyCandidatesV1({
					modelCatalog: input.modelCatalog,
					...input.agentDefaultRelayKeyPolicy,
					committedModelBinding,
					candidateModelBinding,
					validation: input.personalRelayKeyValidation,
				})
			: undefined;
	// 部署提供了自己的 API candidates 时，必须同时提供对应的验证，不混用部署 Relay 的
	// 验证（两者的端点来源可能不同）；只给其一时不装配，标准模板 API 创建失败关闭（ADR-0029）。
	const explicitApiRelayKey = input.agentApiCreation?.candidates
		? input.agentApiCreation.verify
			? {
					candidates: input.agentApiCreation.candidates,
					verify: input.agentApiCreation.verify,
				}
			: undefined
		: deploymentDefaultRelayKey;
	const apiCandidates = explicitApiRelayKey?.candidates;
	const apiVerify = explicitApiRelayKey?.verify;
	const apiModelAdmission = input.agentApiCreation?.keylessModelAdmission;
	// 平台身份入口只在部署装配了 Auth Gateway 时可用；浏览器与 API 创建两条准入路径
	// 使用同一个事实（#3034，工程 Spec §14.3）。
	const platformIdentityEntryAvailable = input.customAgentGateway !== undefined;
	const admissions = createDeploymentAdmissionsV1({
		...input,
		currentIdentity: identityScope.currentIdentity,
		platformIdentityEntryAvailable,
	});
	const keylessModelAdmission = apiModelAdmission
		? { admitModels: apiModelAdmission.admitModels.bind(apiModelAdmission) }
		: {
				admitModels: admissions.keylessModelAdmission.admitModels.bind(
					admissions.keylessModelAdmission,
				),
			};
	// Capture the same startup policy as browser admission; only the principal varies per request.
	const apiAdmissionInput = {
		imageRepository: input.imageRepository,
		platformIdentityEntryAvailable,
		registry: {
			...input.registry,
			policy: {
				authorize: input.registry.policy.authorize.bind(input.registry.policy),
			},
		},
		templates: input.templates.map(({ loadValidation, ...template }) => ({
			...structuredClone(template),
			...(loadValidation ? { loadValidation } : {}),
		})),
		modelCatalog: { ...input.modelCatalog },
		channelPolicy: structuredClone(input.channelPolicy),
		// API Token 创建路径必须使用与浏览器路径相同的多服务档位与上限（#2396）。
		...(input.multiServiceResourceProfiles !== undefined
			? {
					multiServiceResourceProfiles: structuredClone(
						input.multiServiceResourceProfiles,
					),
				}
			: {}),
		...(input.multiServiceResourceCap !== undefined
			? {
					multiServiceResourceCap: structuredClone(
						input.multiServiceResourceCap,
					),
				}
			: {}),
	};
	const deploymentConfiguration = createDeploymentConfigurationProjectionV2({
		templates: input.templates,
		modelCatalog: input.modelCatalog,
		multiServiceResourceProfiles: input.multiServiceResourceProfiles,
		multiServiceResourceCap: input.multiServiceResourceCap,
	});
	// Spec §13.5.7: approved one-time system access names no Consumer. It is exclusive with
	// the legacy deployment-wide Consumer profile; supplying both closes Connection.
	const systemAccessMode =
		input.connectionSystemAccess !== undefined ||
		input.connectionSystemAccessApproval !== undefined;
	let standardInstallation: ProductionPlatformApiInputV1["connectionInstallation"];
	if (input.connectionInstallation) {
		const { manualInstallation: _manualInstallation, ...candidate } =
			input.connectionInstallation;
		if (
			candidate.configuration !== undefined ||
			candidate.bindingsByAgent !== undefined ||
			candidate.bindingsByAgentAndPrincipal !== undefined
		)
			standardInstallation = candidate;
	}
	// The exception route only rides the same approved system access, never a
	// static installation or the legacy Consumer profile.
	const manualInstallation =
		systemAccessMode &&
		!standardInstallation &&
		input.connectionManualInstallation &&
		isDeepStrictEqual(
			input.connectionManualInstallation.policy.systemAccess,
			input.connectionSystemAccess,
		) &&
		isDeepStrictEqual(
			input.connectionManualInstallation.policy.approval,
			input.connectionSystemAccessApproval,
		)
			? input.connectionManualInstallation
			: undefined;
	const connectionCapability: ReturnType<typeof createConnectionCapability> =
		!systemAccessMode
			? createConnectionCapability(
					input.connectionConsumerProfile,
					input.connectionConsumerProfileApproval,
					input.connectionWebPath,
				)
			: input.connectionConsumerProfile !== undefined ||
					input.connectionConsumerProfileApproval !== undefined
				? { status: "unavailable", schemaVersion: 1, reason: "invalid" }
				: createConnectionSystemAccessCapability(
						input.connectionSystemAccess,
						input.connectionSystemAccessApproval,
						input.connectionWebPath,
					);
	const secretEncryptor = createSecretEncryptorV1({
		encryptionKeys: input.encryptionKeys,
	});
	const secrets = createDeploymentSecretPreparation(secretEncryptor);
	// Spec §13.5.7: verification uses only the one-time system access origin; the
	// credential is encrypted with the deployment public key and never decrypted here.
	const connectionAssociation: PlatformApiAssemblyInput["connectionAssociation"] =
		connectionCapability.status === "available"
			? {
					verify: createConnectionAssociationVerifierV1({
						publicOrigin: connectionCapability.publicOrigin,
					}),
					encrypt: (binding, credential) =>
						secretEncryptor.encrypt(
							connectionServiceCredentialSecretInputV1(
								binding,
								credential,
								new Date().toISOString(),
							),
						),
				}
			: undefined;
	const validatePersonalRelayKey = input.personalRelayKeyValidation
		? createPersonalRelayKeyValidatorV1(input.personalRelayKeyValidation)
		: undefined;
	const relayKeyEncryptor =
		validatePersonalRelayKey || apiCandidates
			? createRelayKeyEncryptorV1({ encryptionKeys: input.encryptionKeys })
			: undefined;
	const personalRelayKeys: PlatformApiAssemblyInput["personalRelayKeys"] =
		validatePersonalRelayKey && relayKeyEncryptor
			? {
					confirmUsage: input.confirmPersonalRelayKeyUsage,
					validate: validatePersonalRelayKey,
					encrypt: (binding, keyValue) =>
						relayKeyEncryptor.encrypt({ ...binding, plaintext: keyValue }),
					async currentIdentity(traceId) {
						try {
							const current = await identityScope.currentIdentity(traceId);
							return {
								userId: current.userId,
								accountStatus: current.accountStatus,
								authorizationRevision: current.authorizationRevision,
							};
						} catch (error) {
							throw new PersonalRelayKeyErrorV1(
								error instanceof HttpProtocolError && error.status === 401
									? "authentication_required"
									: error instanceof HttpProtocolError && error.status === 403
										? "not_authorized"
										: "unavailable",
							);
						}
					},
				}
			: undefined;
	const userGovernance =
		input.userGovernance ??
		new PostgresPlatformUserDisablesV1(input.databaseUrl, async (userId) => {
			if (!input.identity.resolveMaterialGrantActor) throw new Error();
			const actor = await input.identity.resolveMaterialGrantActor(userId);
			return actor
				? {
						userId: actor.userId,
						accountStatus: actor.accountStatus,
						isSystemAdmin: actor.isSystemAdmin,
					}
				: null;
		});
	const connectionHistoricalRevocation = createConnectionHistoricalRevocationV1(
		input.connectionHistoricalRevocation,
	);
	const loadAuthorityContext = async () => {
		const authority = await input.loadAuthorityContext();
		const users = await Promise.all(
			authority.users.map(async (user) => {
				if (user.accountStatus !== "active") return user;
				return {
					...user,
					accountStatus: (await userGovernance.isPlatformDisabled(user.userId))
						? ("disabled" as const)
						: user.accountStatus,
				};
			}),
		);
		return { ...authority, users };
	};
	return {
		candidateAdmission: input.candidateAdmission,
		candidateAgentId: input.candidateAgentId,
		...(input.connectionConsumerRegistration !== undefined
			? {
					connectionConsumerRegistration:
						captureConnectionConsumerRegistrationPolicyV1(
							input.connectionConsumerRegistration,
						),
				}
			: {}),
		...(input.connectionRegistrationOwnerRead
			? {
					connectionRegistrationOwnerRead:
						input.connectionRegistrationOwnerRead,
				}
			: {}),
		...(connectionHistoricalRevocation
			? { connectionHistoricalRevocation }
			: {}),
		sdkSessionWriteApprovals: input.sdkSessionWriteApprovals,
		codexWorkspaceSummary: input.codexWorkspaceSummary,
		...(input.sessionSandboxReserves
			? { sessionSandboxReserves: input.sessionSandboxReserves }
			: {}),
		workspaceCheckpointProfile: input.workspaceCheckpointProfile,
		...(input.operations ? { operations: input.operations } : {}),
		// System access never carries a static or shared Consumer installation.
		...(standardInstallation && !systemAccessMode
			? {
					connectionInstallation: {
						...standardInstallation,
						...(standardInstallation.bindingsByAgent !== undefined
							? {}
							: {
									profile: input.connectionConsumerProfile,
									approval: input.connectionConsumerProfileApproval,
								}),
					},
				}
			: manualInstallation
				? {
						connectionInstallation: {
							publicOrigin: manualInstallation.publicOrigin,
							manualInstallation: manualInstallation.policy,
						},
					}
				: {}),
		...(input.connectionInstallationCallback
			? { connectionInstallationCallback: input.connectionInstallationCallback }
			: {}),
		...(input.applicationCredentialMaterialDelivery
			? {
					applicationCredentialMaterialDelivery:
						input.applicationCredentialMaterialDelivery,
				}
			: {}),
		...(input.applicationCredentialDelivery
			? { applicationCredentialDelivery: input.applicationCredentialDelivery }
			: {}),
		agentApiCreation: {
			allowedPrincipals,
			loadAuthorityContext,
			admissions: ({ principal, authorizationAdmission }) => ({
				...createDeploymentAdmissionsV1({
					...apiAdmissionInput,
					currentApiPrincipal: async () => principal,
				}),
				authorizationAdmission,
				...(keylessModelAdmission ? { keylessModelAdmission } : {}),
			}),
			prepareSecrets: secrets.prepareAgentApiSecrets,
			...(relayKeyEncryptor && apiCandidates && apiVerify
				? {
						defaultRelayKey: {
							confirmUsage: input.confirmAgentDefaultRelayKeyUsage,
							candidates: apiCandidates,
							verify: apiVerify,
							encrypt: (binding, plaintext) =>
								relayKeyEncryptor.encrypt({ ...binding, plaintext }),
						},
					}
				: {}),
		},
		...(personalRelayKeys ? { personalRelayKeys } : {}),
		readModelDisplayNames,
		...(input.modelDisplayMetadata === undefined
			? {}
			: {
					readRequestedModelDisplayName: async (model: {
						readonly endpointId: string;
						readonly modelId: string;
					}) => {
						const names = await readModelDisplayNames(
							identityScope.currentRequest().signal,
						);
						return names(model);
					},
				}),
		...(personalRelayKeys && relayKeyEncryptor && deploymentDefaultRelayKey
			? {
					agentDefaultRelayKeys: {
						confirmUsage: input.confirmAgentDefaultRelayKeyUsage,
						currentIdentity: personalRelayKeys.currentIdentity,
						encrypt: (
							binding: AgentDefaultRelayKeyBindingV1,
							keyValue: string,
						) => relayKeyEncryptor.encrypt({ ...binding, plaintext: keyValue }),
						candidates: deploymentDefaultRelayKey.candidates,
						verify: deploymentDefaultRelayKey.verify,
					},
				}
			: {}),
		...(input.wecom ? { wecom: input.wecom } : {}),
		...(input.wecomIdentity ? { wecomIdentity: input.wecomIdentity } : {}),
		...(input.wecomCredentialEncryptionKeys
			? { wecomCredentialEncryptionKeys: input.wecomCredentialEncryptionKeys }
			: {}),
		...(input.wecomApplicationSetup
			? { wecomApplicationSetup: input.wecomApplicationSetup }
			: {}),
		...(input.wecomBotQr ? { wecomBotQr: input.wecomBotQr } : {}),
		...(input.files ? { files: input.files } : {}),
		...(input.workspaceSnapshotDeployment
			? { workspaceSnapshotDeployment: input.workspaceSnapshotDeployment }
			: {}),
		...(input.evaluation ? { evaluation: input.evaluation } : {}),
		...(input.agentVersion !== undefined
			? { agentVersion: input.agentVersion }
			: {}),
		externalServiceEncryptor: secretEncryptor,
		databaseUrl: input.databaseUrl,
		userGovernance,
		taskAdmissionPolicy: input.taskAdmissionPolicy,
		identity: input.identity,
		requestScope: identityScope.requestScope,
		conversationReplayWindow: input.conversationReplayWindow,
		conversationReplayWindowMs: input.conversationReplayWindowMs,
		conversationEventWindow: input.conversationEventWindow,
		...(input.directory ? { directory: input.directory } : {}),
		...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
		...(input.modelDirectory ? { modelDirectory: input.modelDirectory } : {}),
		...(input.savedKeyCandidates
			? { savedKeyCandidates: input.savedKeyCandidates }
			: {}),
		...(input.nativeMetadata ? { nativeMetadata: input.nativeMetadata } : {}),
		...(browserHandoffWorker ? { browserHandoffWorker } : {}),
		...(input.nativeMetadataWorker
			? { nativeMetadataWorker: input.nativeMetadataWorker }
			: {}),
		...(input.nativeMetadataCurrent
			? { nativeMetadataCurrent: input.nativeMetadataCurrent }
			: {}),
		...(input.nativeCapabilityInvocation
			? { nativeCapabilityInvocation: input.nativeCapabilityInvocation }
			: {}),
		...(input.nativeCapabilityMetadata
			? { nativeCapabilityMetadata: input.nativeCapabilityMetadata }
			: {}),
		...(input.browserCommands
			? { browserCommands: input.browserCommands }
			: {}),
		...(input.providerImport ? { providerImport: input.providerImport } : {}),
		...(input.customAgentGateway
			? {
					customAgentGateway: input.customAgentGateway,
				}
			: {}),
		connectionCapability,
		...(connectionAssociation ? { connectionAssociation } : {}),
		allocateApplicationIds: allocateDeploymentApplicationIds,
		prepareApplicationSecrets: secrets.prepareApplicationSecrets,
		prepareConfigurationSecrets: secrets.prepareConfigurationSecrets,
		admissions: ({ configurationQuery }) => ({
			...(committedModelBinding
				? createDeploymentAdmissionsV1(
						{
							...input,
							currentIdentity: identityScope.currentIdentity,
							platformIdentityEntryAvailable,
						},
						committedModelBinding,
					)
				: admissions),
			authorizationAdmission: createDeploymentAuthorizationAdmission({
				identityScope,
				configurationQuery,
				loadAuthorityContext,
			}),
		}),
		deploymentConfiguration: {
			identity: input.identity,
			read: deploymentConfiguration,
			readBrowsers: input.readDeploymentBrowsers,
		},
		presentAgent: {
			create: ({ configurationQuery }) =>
				createDeploymentPresentation({
					identityScope,
					configurationQuery,
					resourceProfile,
					imageRepository: input.imageRepository,
					modelSelectionAvailable:
						input.modelSelection !== undefined ||
						input.modelDirectory !== undefined,
					readModelDisplayNames,
					...(input.resolveCustomAgentInteractionUrl
						? {
								resolveCustomAgentInteractionUrl:
									input.resolveCustomAgentInteractionUrl,
							}
						: {}),
				}),
		},
	};
}
