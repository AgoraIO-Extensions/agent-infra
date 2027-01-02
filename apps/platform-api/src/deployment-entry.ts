import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { types } from "node:util";
import {
	createDirectoryClient,
	requireCurrentSnapshot,
	resolveActiveMemberByEmail,
} from "@agent-infra/enterprise-directory";
import { createWecomEmployeeIdentity } from "@agent-infra/identity";
import {
	bindStandardTemplateRegistryDeploymentV1,
	readPublishedBrowserDeclarationV1,
} from "@agent-infra/image-registry/deployment";
import {
	createDeploymentBrowserReader,
	previewCandidateDecisionTokenFile,
	previewCandidateSha256,
	readClaudePaseoCandidateBindingV1,
	readCodexWorkspaceSummaryReleaseV1,
	readInstalledPaseoStdioCandidateV1,
	readSdkSessionWriteApprovalsV1,
} from "@agent-infra/model-catalog";
import { readOperationsConfigurationV2 } from "@agent-infra/observability/operations";
import {
	captureConnectionConsumerRegistrationPolicyV1,
	parseEvaluationAnalysisPolicyV1,
} from "@agent-infra/platform-core";
import {
	type ConnectionManualInstallationDeploymentV1,
	decideConnectionManualInstallationDeploymentV1,
	PostgresAgentConfigurationQueryV1,
	PostgresOidcIdentityStore,
	PostgresPlatformUserDisablesV1,
	readConnectionManualInstallationEnvironmentV1,
} from "@agent-infra/platform-store";
import {
	readConnectionConsumerEnvironmentConfigurationV1,
	readConnectionSystemAccessEnvironmentConfigurationV1,
} from "./connection-consumer-environment.js";
import {
	createProtectedConnectionInstallationForwarder,
	isProtectedConnectionCallbackTransportReadyV1,
} from "./connection-installation-callback-forwarder.js";
import {
	createProductionNativeMetadataReaderFromWorkerV1,
	inspectProductionRelayKeyPolicyV1,
	mergeProductionPlatformApiDeploymentPortsV1,
	type ProductionPlatformApiInputV1,
	resolveDeploymentSkillAgentVersionV1,
} from "./deployment.js";
import {
	createDirectoryOrganizationAuthorityResolverV1,
	createDirectoryOrganizationIdsResolverV1,
} from "./directory-authority.js";
import { createProductionPlatformFileDeploymentFromEnvironmentV1 } from "./file-deployment.js";
import {
	type AutomaticTemplatePublicationInputV1,
	createAutomaticTemplatePublicationAppV1,
	createPostgresOidcBrowserDeployment,
	createProductionPlatformApiAssemblyInputV1,
	createProductionSingleAgentTemplateReleaseAppV1,
} from "./index.js";
import { createOidcEmployeeDirectory } from "./oidc-employee-directory.js";
import { createOrdinaryProductionReadbackApp } from "./ordinary-production-readback.js";
import { createApiPreviewCandidateAdmissionV1 } from "./preview-candidate-adoption.js";
import { createSessionComputeRecoveryAppV1 } from "./session-compute-recovery.js";
import { bindSessionComputeRecoveryDeploymentV1 } from "./session-compute-recovery-deployment.js";
import { loadPlatformApiSessionReserveDeploymentV1 } from "./session-reserve-deployment.js";
import { readCommittedTemplateModelBindingV1 } from "./template-release.js";
import { createTrustedProxyVerifier } from "./trusted-proxy.js";

type DeploymentStandardTemplateReleaseInputV1 = Pick<
	Parameters<typeof createProductionSingleAgentTemplateReleaseAppV1>[0],
	| "target"
	| "loadReleaseBinding"
	| "candidate"
	| "runtimeImagePublication"
	| "templateUpgrade"
>;

// The mounted module supplies current directory, policy, Registry and catalog facts.
// Credentials remain in API-only files; the proxy token is a separate Compose Secret.
const configurationModule = process.env.PLATFORM_API_CONFIGURATION_MODULE;
if (!configurationModule || new URL(configurationModule).protocol !== "file:") {
	throw new Error("PLATFORM_API_CONFIGURATION_MODULE must be a file URL");
}
const {
	oidc,
	verifiedWecomMember,
	directorySnapshot,
	publicOrigin,
	connectionWebPath,
	connectionConsumerProfile,
	connectionConsumerProfileApproval,
	connectionSystemAccess,
	connectionSystemAccessApproval,
	connectionInstallationConfiguration,
	connectionManualInstallationClientName,
	connectionConsistencyExceptionApproval,
	connectionInstallationsByAgent,
	connectionInstallationsByAgentAndPrincipal,
	connectionInstallationCallback,
	connectionHistoricalRevocation,
	connectionRegistrationOwnerRead,
	applicationCredentialDelivery,
	applicationCredentialMaterialDelivery,
	apiInput: apiInputFromModule,
	paseoStdioCandidateTarget,
	workspaceCheckpointProfile,
	customAgentGateway,
	modelSelection,
	modelDirectory,
	savedKeyCandidates,
	nativeMetadata,
	nativeMetadataWorker: configuredNativeMetadataWorker,
	nativeMetadataResolveRequest,
	nativeMetadataRequestRegistry,
	nativeMetadataCurrent,
	nativeCapabilityInvocation,
	nativeCapabilityMetadata,
	browserCommands,
	providerImport,
	directorySearch,
	standardTemplateReleaseInput,
	automaticTemplatePublication,
	sessionComputeRecovery,
} = await import(configurationModule);

const claudePaseoCandidate =
	await readClaudePaseoCandidateBindingV1(configurationModule);
const paseoStdio = await readInstalledPaseoStdioCandidateV1(
	configurationModule,
	claudePaseoCandidate,
	paseoStdioCandidateTarget,
);
const apiInput = {
	...apiInputFromModule,
	claudePaseoCandidate,
	// §13.5.7: the approved deployment configuration selects the offline source.
	connectionHistoricalRevocation,
	readDeploymentBrowsers: createDeploymentBrowserReader(
		configurationModule,
		apiInputFromModule.templates ?? [],
		readPublishedBrowserDeclarationV1,
	),
	registry: bindStandardTemplateRegistryDeploymentV1(
		apiInputFromModule.registry,
		process.env.AGENT_INFRA_STANDARD_TEMPLATE_REGISTRY,
	),
};

export function readPlatformClaudePaseoCandidateV1() {
	return apiInput.claudePaseoCandidate;
}

const registrationInput = apiInput.connectionConsumerRegistration;
const registrationMode =
	registrationInput && !types.isProxy(registrationInput)
		? Object.getOwnPropertyDescriptor(registrationInput, "mode")
		: undefined;
const ownerReadOnly = registrationMode?.value === "owner_read_only";
const wrappedPolicy = ownerReadOnly
	? Object.getOwnPropertyDescriptor(registrationInput, "policy")
	: undefined;
if (
	ownerReadOnly &&
	(!registrationMode?.enumerable ||
		Reflect.ownKeys(registrationInput).length !== 2 ||
		!wrappedPolicy?.enumerable ||
		!connectionRegistrationOwnerRead)
)
	throw new Error("CONNECTION_REGISTRATION_OWNER_CONFIGURATION_INVALID");
const registrationPolicy =
	registrationInput === undefined
		? undefined
		: captureConnectionConsumerRegistrationPolicyV1(
				ownerReadOnly ? wrappedPolicy?.value : registrationInput,
			);

const sdkSessionWriteApprovals = await readSdkSessionWriteApprovalsV1(
	"/app/deployment/sdk-session-write-approvals.json",
	process.env.AGENT_INFRA_SDK_SESSION_WRITE_APPROVALS_SHA256,
	process.env.AGENT_INFRA_SDK_SESSION_WRITE_PHASE,
);
const sessionReserveDeployment =
	await loadPlatformApiSessionReserveDeploymentV1(
		apiInput?.sessionSandboxReserves,
		process.env.PLATFORM_API_SESSION_RESERVES_FILE,
	);
/** Private deployment readback; never registered as an HTTP route. */
export function readPlatformSessionReserveDeploymentV1() {
	return structuredClone(sessionReserveDeployment);
}

// Spec §13.5.7: per-Agent Consumers come only from associations. Static per-Agent
// deployment bindings are no longer accepted; their presence closes installation.
const staticPerAgentConnectionBindings =
	connectionInstallationsByAgent !== undefined ||
	connectionInstallationsByAgentAndPrincipal !== undefined;
const moduleSystemAccess =
	connectionSystemAccess !== undefined ||
	connectionSystemAccessApproval !== undefined;
const environmentSystemAccess =
	moduleSystemAccess ||
	connectionConsumerProfile !== undefined ||
	connectionConsumerProfileApproval !== undefined
		? undefined
		: readConnectionSystemAccessEnvironmentConfigurationV1(process.env);
const environmentConnectionConsumer =
	moduleSystemAccess ||
	environmentSystemAccess !== undefined ||
	connectionConsumerProfile !== undefined ||
	connectionConsumerProfileApproval !== undefined
		? undefined
		: readConnectionConsumerEnvironmentConfigurationV1(process.env);
if (apiInput?.evaluation?.loadAnalysisPolicy)
	parseEvaluationAnalysisPolicyV1(
		await apiInput.evaluation.loadAnalysisPolicy(),
	);

const resolvedConnectionConsumerProfile =
	connectionConsumerProfile ?? environmentConnectionConsumer?.profile;
const resolvedConnectionConsumerProfileApproval =
	connectionConsumerProfileApproval ?? environmentConnectionConsumer?.approval;
const resolvedConnectionWebPath =
	connectionWebPath ??
	environmentSystemAccess?.webPath ??
	environmentConnectionConsumer?.webPath;
const resolvedConnectionSystemAccess = moduleSystemAccess
	? { system: connectionSystemAccess, approval: connectionSystemAccessApproval }
	: environmentSystemAccess
		? {
				system: environmentSystemAccess.system,
				approval: environmentSystemAccess.approval,
			}
		: undefined;

async function nativeMetadataWorkerFromEnvironment() {
	const baseUrl = process.env.PLATFORM_API_NATIVE_METADATA_WORKER_ORIGIN;
	const tokenFile =
		process.env.PLATFORM_API_NATIVE_METADATA_WORKER_SERVICE_TOKEN_FILE;
	if (baseUrl === undefined || baseUrl === "") return undefined;
	let origin: URL;
	try {
		origin = new URL(baseUrl ?? "");
	} catch {
		throw new Error(
			"PLATFORM_API_NATIVE_METADATA_WORKER_CONFIGURATION_INVALID",
		);
	}
	const localOrigin =
		process.env.PLATFORM_API_NATIVE_METADATA_WORKER_LOCAL === "true";
	const localPort = Number(origin.port);
	const releaseScopedService =
		/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?-platform-worker-native-metadata$/.test(
			origin.hostname,
		);
	if (
		origin.protocol !== "http:" ||
		(origin.hostname !== "platform-worker-native-metadata" &&
			!releaseScopedService) ||
		(localOrigin
			? !Number.isSafeInteger(localPort) || localPort < 1 || localPort > 65_535
			: origin.port !== "") ||
		origin.pathname !== "/" ||
		origin.username ||
		origin.password ||
		origin.search ||
		origin.hash ||
		!tokenFile?.startsWith("/")
	)
		throw new Error(
			"PLATFORM_API_NATIVE_METADATA_WORKER_CONFIGURATION_INVALID",
		);
	let serviceToken: string;
	try {
		serviceToken = (await readFile(tokenFile, "utf8")).trim();
	} catch {
		throw new Error(
			"PLATFORM_API_NATIVE_METADATA_WORKER_CONFIGURATION_INVALID",
		);
	}
	if (!serviceToken)
		throw new Error(
			"PLATFORM_API_NATIVE_METADATA_WORKER_CONFIGURATION_INVALID",
		);
	return {
		baseUrl,
		serviceToken,
		instanceUid: process.env.PLATFORM_API_NATIVE_METADATA_INSTANCE_UID,
	};
}

// Helm/local deployment inputs may provide the fixed Worker ingress without
// editing the deployment module. A module export remains authoritative.
const nativeMetadataWorker =
	configuredNativeMetadataWorker ??
	(nativeMetadata === undefined
		? await nativeMetadataWorkerFromEnvironment()
		: undefined);
const previewCandidateConfigurationUrl = process.env
	.PLATFORM_API_CONFIGURATION_MODULE
	? new URL(process.env.PLATFORM_API_CONFIGURATION_MODULE)
	: undefined;
const expectedCandidateTarget = process.env.PLATFORM_API_CLAUDE_PASEO_TARGET;
const namedCandidate = paseoStdio?.binding ?? claudePaseoCandidate;
const codexWorkspaceSummary = namedCandidate
	? undefined
	: await readCodexWorkspaceSummaryReleaseV1(new URL(configurationModule), {
			role: "api",
			templates: apiInput.templates ?? [],
		});
if (
	paseoStdio &&
	expectedCandidateTarget &&
	expectedCandidateTarget !== paseoStdio.binding.target.agentId
)
	throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
let installedCandidateCoordinator = false;
const candidateAdmission =
	namedCandidate && previewCandidateConfigurationUrl
		? await (async () => {
				const binding = namedCandidate;
				const configurationUrl = previewCandidateConfigurationUrl;
				const [bindingBytes, credential] = await Promise.all([
					paseoStdio
						? undefined
						: readFile(
								new URL(
									"claude-paseo-candidate-binding.json",
									configurationUrl,
								),
							),
					readFile(
						new URL(previewCandidateDecisionTokenFile, configurationUrl),
						"utf8",
					).catch(() => ""),
				]);
				const instance = process.env.PLATFORM_API_NATIVE_METADATA_INSTANCE_UID;
				const bindingSha256 =
					paseoStdio?.bindingSha256 ??
					(bindingBytes && previewCandidateSha256(bindingBytes));
				const context = apiInput.templates.find(
					(entry: { templateId: string }) =>
						entry.templateId === binding.target.templateId,
				)?.validationContext;
				const installedTarget = paseoStdio
					? context?.sourceCommit === binding.scope.source &&
						context?.namespace === binding.scope.namespace &&
						context?.clusterUid === binding.target.clusterUid &&
						context?.namespaceUid === binding.target.namespaceUid &&
						context?.installationId === binding.target.installationId &&
						(!expectedCandidateTarget ||
							expectedCandidateTarget === binding.target.agentId)
					: expectedCandidateTarget === binding.target.agentId;
				if (
					!installedTarget ||
					!bindingSha256 ||
					!nativeMetadataWorker ||
					!instance ||
					!/^[a-f0-9]{64}$/u.test(credential)
				)
					return async ({
						agentId,
						session,
					}: Parameters<
						NonNullable<ProductionPlatformApiInputV1["candidateAdmission"]>
					>[0]) => {
						if (
							agentId === binding.target.agentId &&
							(!paseoStdio || !session || session.paseoStdioCandidate)
						)
							throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
						return undefined;
					};
				installedCandidateCoordinator = true;
				return createApiPreviewCandidateAdmissionV1({
					binding,
					instance,
					origin: nativeMetadataWorker.baseUrl,
					credential,
					bindingSha256,
				});
			})()
		: expectedCandidateTarget
			? async ({ agentId }: { agentId: string }) => {
					if (expectedCandidateTarget === agentId)
						throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
					return undefined;
				}
			: undefined;

export function readPlatformClaudePaseoCoordinatorV1() {
	return installedCandidateCoordinator;
}

/** Read the selection used by the assembled admission path inside the API deployment. */
export function readPlatformPaseoStdioCandidateV1() {
	if (paseoStdio && !installedCandidateCoordinator)
		throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
	return paseoStdio;
}

const databaseUrl = process.env.PLATFORM_DATABASE_URL;
const operations = await readOperationsConfigurationV2().catch(() => {
	console.warn(
		JSON.stringify({
			service: "platform-api",
			code: "OPERATIONS_CONFIGURATION_UNAVAILABLE",
		}),
	);
	return undefined;
});
if (!databaseUrl) throw new Error("PLATFORM_DATABASE_URL is required");
const deploymentAgentVersion = resolveDeploymentSkillAgentVersionV1(
	apiInput?.agentVersion,
	process.env.AGENT_INFRA_AGENT_VERSION,
);
const configuredDatabaseUrl = databaseUrl;
if (!oidc || !directorySnapshot)
	throw new Error("OIDC and directory snapshot configuration are required");
if (typeof directorySearch !== "function")
	throw new Error("Directory search authority is required");
const organizationAuthority =
	createDirectoryOrganizationAuthorityResolverV1(directorySnapshot);
const organizationIds =
	createDirectoryOrganizationIdsResolverV1(directorySnapshot);
const tokenFile = process.env.PLATFORM_API_PROXY_TOKEN_FILE;
if (!tokenFile?.startsWith("/")) {
	throw new Error("PLATFORM_API_PROXY_TOKEN_FILE must be an absolute path");
}
const trustedProxyToken = await readFile(tokenFile, "utf8");
const oidcStore = new PostgresOidcIdentityStore(databaseUrl);
const employeeSnapshots = createDirectoryClient(directorySnapshot);
const directory = createOidcEmployeeDirectory(
	oidc,
	oidcStore,
	employeeSnapshots,
);
const freshDirectory = createOidcEmployeeDirectory(oidc, oidcStore, {
	loadCurrent: employeeSnapshots.loadFresh,
});

const userGovernance = new PostgresPlatformUserDisablesV1(
	databaseUrl,
	async (userId) => {
		const account = await directory.currentByUserId(userId);
		return account
			? {
					userId: account.userId,
					accountStatus: account.accountStatus,
					isSystemAdmin: account.roles.includes("system_admin"),
				}
			: null;
	},
);
const browser = createPostgresOidcBrowserDeployment({
	oidc: {
		...oidc,
		store: oidcStore,
		verifiedAccount: directory.verifiedAccount,
	},
	databaseUrl,
	directory,
	isPlatformDisabled: userGovernance.isPlatformDisabled.bind(userGovernance),
	organizationIds,
	organizationAuthority,
	freshTaskAuthority: {
		currentByUserId: freshDirectory.currentByUserId,
		organizationAuthority: createDirectoryOrganizationAuthorityResolverV1(
			directorySnapshot,
			true,
		),
	},
	publicOrigin,
	trustedProxyToken,
});
// #4199 C2 (Spec §13.5.1): the M1 exception route opens only for the approved
// one-time system access plus an exception approval record that passes its
// schema, is bound to that access and has not expired, with the Principals
// confirmed outside the exception resolved from the Platform DB. The module's
// `apiInput.connectionInstallation.manualInstallation` is never a source.
const manualInstallationEnvironment =
	readConnectionManualInstallationEnvironmentV1(process.env);
const manualExceptionApproval =
	connectionConsistencyExceptionApproval ??
	manualInstallationEnvironment.exceptionApproval;
const manualInstallationRequested =
	manualExceptionApproval !== undefined ||
	connectionManualInstallationClientName !== undefined ||
	apiInput?.connectionInstallation?.manualInstallation !== undefined;
const connectionCallbackAuthFile =
	process.env.PLATFORM_API_CONNECTION_CALLBACK_AUTH_FILE;
const connectionCallbackHostCaFile =
	process.env.PLATFORM_API_CONNECTION_CALLBACK_HOST_CA_FILE;
// The configuration module is imported at runtime, so its callback forwarder
// counts only with a callable `forward`; the same value decides readiness and
// is the one handed to the assembly. A malformed export is never used.
const moduleCallbackForwarder =
	typeof (connectionInstallationCallback as { forward?: unknown } | undefined)
		?.forward === "function"
		? connectionInstallationCallback
		: undefined;
// §13.5.6: a manual installation is confirmed only through its callback, so the
// route needs a protected delivery to the original Host: the deployment
// module's forwarder, or the protected callback credential and Session Host CA.
const manualCallbackDelivery =
	manualExceptionApproval !== undefined &&
	(moduleCallbackForwarder !== undefined ||
		(await isProtectedConnectionCallbackTransportReadyV1(
			connectionCallbackAuthFile,
			connectionCallbackHostCaFile,
		)))
		? "ready"
		: "unavailable";
// The Worker entry takes the same decision from the same inputs (#4199 C2).
const manualInstallation: ConnectionManualInstallationDeploymentV1 =
	await decideConnectionManualInstallationDeploymentV1({
		exceptionApproval: manualExceptionApproval,
		clientName:
			connectionManualInstallationClientName ??
			manualInstallationEnvironment.clientName,
		standardInstallationConfigured:
			staticPerAgentConnectionBindings ||
			connectionInstallationConfiguration !== undefined,
		...(resolvedConnectionSystemAccess
			? { systemAccess: resolvedConnectionSystemAccess }
			: {}),
		callbackDelivery: manualCallbackDelivery,
		databaseUrl,
	});
if (manualInstallation.status === "enabled")
	console.info(
		JSON.stringify({
			service: "platform-api",
			code: "CONNECTION_MANUAL_INSTALLATION_ENABLED",
			receipt: manualInstallation.receipt,
		}),
	);
else if (manualInstallationRequested)
	console.warn(
		JSON.stringify({
			service: "platform-api",
			code: "CONNECTION_MANUAL_INSTALLATION_DORMANT",
			reason: manualInstallation.reason,
		}),
	);
// The callback route forwards every claimed callback, manual ones included, to the
// original Host with the callback-only credential (Spec §13.5.6); without it the
// route stays closed.
const callbackForwarder =
	moduleCallbackForwarder ??
	(((connectionInstallationConfiguration &&
		!staticPerAgentConnectionBindings) ||
		manualInstallation.status === "enabled") &&
	connectionCallbackAuthFile
		? {
				forward: createProtectedConnectionInstallationForwarder({
					authFile: connectionCallbackAuthFile,
					hostCaFile: connectionCallbackHostCaFile,
				}),
			}
		: undefined);

if (
	nativeMetadata !== undefined &&
	(nativeMetadataWorker !== undefined ||
		nativeMetadataResolveRequest !== undefined)
)
	throw new Error("PLATFORM_NATIVE_METADATA_DUPLICATE");
if (
	nativeMetadataResolveRequest !== undefined &&
	(nativeMetadataWorker === undefined ||
		nativeMetadataRequestRegistry === undefined ||
		nativeMetadataCurrent === undefined)
)
	throw new Error("PLATFORM_NATIVE_METADATA_CONFIGURATION_INVALID");

/**
 * File exchange re-resolves the signed actor against current directory and
 * Platform disable facts through the same current identity mapping as browser
 * sessions; it never reuses a browser session or a stale request identity.
 * Dependency failures propagate and deny the exchange.
 */
const fileDeployment =
	await createProductionPlatformFileDeploymentFromEnvironmentV1({
		resolveActor: (actorId) => browser.resolveCurrentIdentity(actorId),
	});
export const previewFileSdkCredentialsVerified =
	fileDeployment?.previewFileSdkCredentialsVerified === true;

function assembleManualStandardTemplateReleaseApp() {
	if (standardTemplateReleaseInput === undefined) return undefined;
	if (
		typeof standardTemplateReleaseInput !== "object" ||
		standardTemplateReleaseInput === null ||
		!("target" in standardTemplateReleaseInput) ||
		!("loadReleaseBinding" in standardTemplateReleaseInput) ||
		typeof standardTemplateReleaseInput.loadReleaseBinding !== "function"
	)
		return undefined;
	const input =
		standardTemplateReleaseInput as DeploymentStandardTemplateReleaseInputV1;
	return createProductionSingleAgentTemplateReleaseAppV1({
		...apiInput,
		databaseUrl: configuredDatabaseUrl,
		identity: browser.identity,
		loadAuthorityContext: apiInput.loadAuthorityContext,
		target: input.target,
		loadReleaseBinding: input.loadReleaseBinding,
		candidate: input.candidate,
		runtimeImagePublication: input.runtimeImagePublication,
		...(input.templateUpgrade
			? { templateUpgrade: input.templateUpgrade }
			: {}),
	});
}

const employeeWecomAuthority =
	verifiedWecomMember !== undefined
		? createWecomEmployeeIdentity(
				{
					snapshot: createDirectoryClient(directorySnapshot),
					organizationIdForDepartment:
						directorySnapshot.organizationIdForDepartment,
					administratorUserIds: oidc.administratorUserIds,
					verifiedWecomMember,
				},
				oidcStore,
				(id) => userGovernance.isPlatformDisabled(id),
			)
		: undefined;
export const browserAuth = browser.browserAuth;
const manualStandardTemplateRelease =
	assembleManualStandardTemplateReleaseApp();
function assembleStandardTemplateReleaseApp() {
	const manual = manualStandardTemplateRelease;
	if (automaticTemplatePublication === undefined) return manual;
	if (
		!automaticTemplatePublication ||
		typeof automaticTemplatePublication.loadBinding !== "function" ||
		(automaticTemplatePublication.resolveAdministrator !== undefined &&
			typeof automaticTemplatePublication.resolveAdministrator !==
				"function") ||
		!(
			typeof automaticTemplatePublication.serviceAuthentication?.currentKey ===
				"function" ||
			(typeof automaticTemplatePublication.resolveService === "function" &&
				typeof automaticTemplatePublication.isServiceCurrent === "function")
		)
	)
		throw new Error("PLATFORM_TEMPLATE_PUBLICATION_CONFIGURATION_INVALID");
	const automatic = createAutomaticTemplatePublicationAppV1({
		...apiInput,
		databaseUrl: configuredDatabaseUrl,
		identity: browser.identity,
		automaticPublication: {
			...automaticTemplatePublication,
			resolveAdministrator:
				automaticTemplatePublication.resolveAdministrator ??
				browser.resolveCurrentIdentity,
		} as AutomaticTemplatePublicationInputV1,
	});
	if (!manual) return automatic;
	manual.app.route("/", automatic.app);
	return {
		app: manual.app,
		close: async () => {
			await Promise.all([manual.close(), automatic.close()]);
		},
	};
}

export function createDeploymentOperationsApp(
	recoveryStore: import("./assembly.js").PlatformApiAssembly["sessionComputeRecovery"],
	readOrdinaryDeploymentState?: import("./assembly.js").PlatformApiAssembly["readOrdinaryDeploymentState"],
	readOrdinaryWorkerCapacity?: import("./assembly.js").PlatformApiAssembly["readOrdinaryWorkerCapacity"],
	readWorkerNetworkMounts?: import("./assembly.js").PlatformApiAssembly["readWorkerNetworkMounts"],
) {
	const publication = assembleStandardTemplateReleaseApp();
	const ordinary =
		process.env.AGENT_INFRA_ORDINARY_READBACK_INSTALLATION &&
		readOrdinaryDeploymentState &&
		readOrdinaryWorkerCapacity
			? createOrdinaryProductionReadbackApp(
					() => ({
						...JSON.parse(
							process.env.AGENT_INFRA_ORDINARY_READBACK_INSTALLATION ?? "",
						),
						apiPodUid: process.env.PLATFORM_SESSION_RECOVERY_WRITER_POD_UID,
						manifestRevision: process.env
							.AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION
							? Number(process.env.AGENT_INFRA_NETWORK_MOUNTS_MANIFEST_REVISION)
							: undefined,
					}),
					{
						readPlatform: readOrdinaryDeploymentState,
						readDirectory: (signal) =>
							readFile("/run/ordinary-readback/directory-token", "utf8")
								.then((token) =>
									employeeSnapshots.readDeploymentMigrationTime(
										token.trim(),
										signal,
									),
								)
								.catch(() => null),
						readWorkers: readOrdinaryWorkerCapacity,
						readNetworkMounts: readWorkerNetworkMounts,
					},
				)
			: undefined;
	const combined =
		publication && ordinary
			? {
					app: publication.app.route("/", ordinary.app),
					close: async () => {
						await Promise.all([publication.close(), ordinary.close()]);
					},
				}
			: (publication ?? ordinary);
	if (sessionComputeRecovery === undefined) return combined;
	if (!recoveryStore || !configurationModule)
		throw new Error("PLATFORM_SESSION_RECOVERY_STORE_UNAVAILABLE");
	const recovery = createSessionComputeRecoveryAppV1(recoveryStore, {
		...bindSessionComputeRecoveryDeploymentV1(
			configurationModule,
			sessionComputeRecovery,
		),
	});
	if (!combined) return recovery;
	combined.app.route("/", recovery.app);
	return combined;
}

if (
	connectionRegistrationOwnerRead !== undefined &&
	(!registrationPolicy ||
		!directorySnapshot ||
		!connectionRegistrationOwnerRead ||
		typeof connectionRegistrationOwnerRead.credentialHash !== "string" ||
		!/^[a-f0-9]{64}$/.test(connectionRegistrationOwnerRead.credentialHash) ||
		typeof connectionRegistrationOwnerRead.directorySource !== "string" ||
		!/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(
			connectionRegistrationOwnerRead.directorySource,
		))
)
	throw new Error("CONNECTION_REGISTRATION_OWNER_CONFIGURATION_INVALID");
const registrationDirectory = connectionRegistrationOwnerRead
	? createDirectoryClient(directorySnapshot)
	: undefined;
export function createPlatformApiAssemblyInput() {
	const relayKeyPolicy = inspectProductionRelayKeyPolicyV1(apiInput);
	if (relayKeyPolicy.missing.length > 0)
		console.warn(
			JSON.stringify({
				service: "platform-api",
				status: "degraded",
				code: "PLATFORM_RELAY_KEY_POLICY_MISSING",
				fields: relayKeyPolicy.missing,
			}),
		);
	const assembledNativeMetadata =
		nativeMetadata ??
		(nativeMetadataWorker && nativeMetadataResolveRequest
			? {
					reader: createProductionNativeMetadataReaderFromWorkerV1({
						requestRegistry: nativeMetadataRequestRegistry,
						resolveRequest: nativeMetadataResolveRequest,
						worker: nativeMetadataWorker,
					}),
				}
			: undefined);
	const configuredApiInput = mergeProductionPlatformApiDeploymentPortsV1({
		apiInput,
		employeeWecomAuthority,
		...(customAgentGateway !== undefined ? { customAgentGateway } : {}),
		...(modelSelection !== undefined ? { modelSelection } : {}),
		...(modelDirectory !== undefined ? { modelDirectory } : {}),
		...(savedKeyCandidates !== undefined ? { savedKeyCandidates } : {}),
		...(assembledNativeMetadata !== undefined
			? { nativeMetadata: assembledNativeMetadata }
			: {}),
		...(nativeMetadataWorker !== undefined &&
		nativeMetadataResolveRequest === undefined
			? { nativeMetadataWorker }
			: {}),
		...(nativeMetadataCurrent !== undefined ? { nativeMetadataCurrent } : {}),
		...(nativeCapabilityInvocation !== undefined
			? { nativeCapabilityInvocation }
			: {}),
		...(nativeCapabilityMetadata !== undefined
			? { nativeCapabilityMetadata }
			: {}),
		...(browserCommands !== undefined ? { browserCommands } : {}),
		...(providerImport !== undefined ? { providerImport } : {}),
		...(fileDeployment !== undefined ? { files: fileDeployment } : {}),
	});
	const productionInput: ProductionPlatformApiInputV1 = {
		...configuredApiInput,
		candidateAdmission,
		codexWorkspaceSummary,
		candidateAgentId:
			paseoStdio?.binding.target.agentId ??
			expectedCandidateTarget ??
			apiInput.claudePaseoCandidate?.target.agentId,
		workspaceCheckpointProfile,
		committedModelBinding:
			manualStandardTemplateRelease?.readCommittedModelBinding ??
			(async (agentId, source) => {
				const query = new PostgresAgentConfigurationQueryV1({
					databaseUrl: configuredDatabaseUrl,
				});
				try {
					return await readCommittedTemplateModelBindingV1(
						query,
						configuredApiInput.templates,
						agentId,
						source,
					);
				} finally {
					await query.close();
				}
			}),
		...(operations ? { operations } : {}),
		...(deploymentAgentVersion !== undefined
			? { agentVersion: deploymentAgentVersion }
			: {}),
		sdkSessionWriteApprovals,
		...(sessionReserveDeployment.configuration
			? {
					sessionSandboxReserves: structuredClone(
						sessionReserveDeployment.configuration,
					),
				}
			: {}),

		userGovernance,
		directory: { identity: browser.identity, search: directorySearch },
		connectionConsumerProfile: resolvedConnectionConsumerProfile,
		connectionConsumerProfileApproval:
			resolvedConnectionConsumerProfileApproval,
		...(resolvedConnectionSystemAccess
			? {
					connectionSystemAccess: resolvedConnectionSystemAccess.system,
					connectionSystemAccessApproval:
						resolvedConnectionSystemAccess.approval,
				}
			: {}),
		connectionWebPath: resolvedConnectionWebPath,
		connectionConsumerRegistration: ownerReadOnly
			? undefined
			: registrationPolicy,
		connectionRegistrationOwnerRead:
			connectionRegistrationOwnerRead && registrationDirectory
				? {
						...(ownerReadOnly ? { readOnlyPolicy: registrationPolicy } : {}),
						credentialHash: connectionRegistrationOwnerRead.credentialHash,
						directorySource: connectionRegistrationOwnerRead.directorySource,
						readIdentity: async (ownerId, signal) => {
							signal.throwIfAborted();
							const account = await directory.currentByUserId(ownerId);
							if (
								!account ||
								account.userId !== ownerId ||
								account.accountStatus !== "active"
							)
								return undefined;
							signal.throwIfAborted();
							const snapshot = requireCurrentSnapshot(
								await createDirectoryClient({
									...directorySnapshot,
									fetch: (target, init) =>
										(directorySnapshot.fetch ?? fetch)(target, {
											...init,
											signal: AbortSignal.any([
												signal,
												...(init?.signal ? [init.signal] : []),
											]),
										}),
								}).loadCurrent(),
							);
							if (
								snapshot.source !==
								connectionRegistrationOwnerRead.directorySource
							)
								return undefined;
							const member = resolveActiveMemberByEmail(
								snapshot,
								account.email,
							);
							signal.throwIfAborted();
							signal.throwIfAborted();
							const current = await directory.currentByUserId(ownerId);
							signal.throwIfAborted();
							if (
								!member ||
								!current ||
								current.userId !== ownerId ||
								current.accountStatus !== "active" ||
								current.authorizationRevision !==
									account.authorizationRevision ||
								current.email !== account.email
							)
								return undefined;
							return {
								userId: ownerId,
								accountStatus: "active",
								wechatUserId: member.userId,
								email: member.email,
								expiresAt: snapshot.validUntil,
								revision: createHash("sha256")
									.update(
										JSON.stringify([
											account.authorizationRevision,
											snapshot.source,
											member.userId,
											member.email,
											member.active,
										]),
									)
									.digest("hex"),
							};
						},
					}
				: undefined,
		...(connectionInstallationConfiguration && !staticPerAgentConnectionBindings
			? {
					connectionInstallation: {
						configuration: connectionInstallationConfiguration,
						publicOrigin,
					},
				}
			: {}),
		...(manualInstallation.status === "enabled"
			? {
					connectionManualInstallation: {
						publicOrigin,
						policy: structuredClone(manualInstallation.policy),
					},
				}
			: {}),
		...(callbackForwarder
			? {
					connectionInstallationCallback: {
						forward: callbackForwarder.forward,
						isTrustedProxyRequest:
							createTrustedProxyVerifier(trustedProxyToken),
					},
				}
			: {}),
		...(applicationCredentialMaterialDelivery
			? { applicationCredentialMaterialDelivery }
			: {}),
		...(applicationCredentialDelivery ? { applicationCredentialDelivery } : {}),
		databaseUrl: configuredDatabaseUrl,
		identity: browser.identity,
	};
	return createProductionPlatformApiAssemblyInputV1(
		productionInput,
		nativeMetadataWorker,
	);
}
