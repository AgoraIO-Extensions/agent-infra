import type { startObservability } from "@agent-infra/observability";
import { createHttpObservability } from "@agent-infra/observability/http";
import { Hono } from "hono";
import {
	type CustomAgentAuthGatewayRouteOptionsV1,
	registerCustomAgentAuthGatewayRoutesV1,
} from "./custom-agent-auth-gateway.js";
import {
	type AgentApiCreationRouteDependencies,
	registerAgentApiCreationRoutes,
} from "./http/agent-api-creation-routes.js";
import {
	type AgentApiLifecycleRouteDependencies,
	registerAgentApiLifecycleRoutes,
} from "./http/agent-api-lifecycle-routes.js";
import {
	type AgentApplicationGrantRouteDependencies,
	registerAgentApplicationGrantRoutes,
} from "./http/agent-application-grant-routes.js";
import {
	type AgentConnectionAssociationRoutesDependencies,
	registerAgentConnectionAssociationRoutes,
} from "./http/agent-connection-association-routes.js";
import {
	type AgentDefaultRelayKeyRoutesDependencies,
	registerAgentDefaultRelayKeyRoutes,
} from "./http/agent-default-relay-key-routes.js";
import {
	type AgentUserManageGrantRouteDependencies,
	registerAgentUserManageGrantRoutes,
} from "./http/agent-user-manage-grant-routes.js";
import {
	type AgentUserUseGrantRouteDependencies,
	registerAgentUserUseGrantRoutes,
} from "./http/agent-user-use-grant-routes.js";
import { registerApplicationApiCredentialRoutes } from "./http/application-api-credential-routes.js";
import {
	type ApplicationCredentialMaterialRouteDependenciesV1,
	registerApplicationCredentialMaterialRoutesV1,
} from "./http/application-credential-material-routes.js";
import {
	type ApplicationMaterialGrantRouteDependencies,
	registerApplicationMaterialGrantRoutes,
} from "./http/application-material-grant-routes.js";
import {
	type ApplicationRegistrationRouteDependencies,
	registerApplicationRegistrationRoutes,
} from "./http/application-registration-routes.js";
import {
	type createBrowserHandoffPageClient,
	registerBrowserHandoffPageRoute,
} from "./http/browser-handoff-page-route.js";
import { HttpProtocolError, requestMetadata } from "./http/common.js";
import {
	type ConnectionInstallationCallbackRouteDependenciesV1,
	registerConnectionInstallationCallbackRoutesV1,
} from "./http/connection-installation-callback-routes.js";
import {
	type ConnectionInstallationRouteDependenciesV1,
	registerConnectionInstallationRoutesV1,
} from "./http/connection-installation-routes.js";
import {
	type ConnectionPrincipalPinRouteDependenciesV1,
	registerConnectionPrincipalPinRoutesV1,
} from "./http/connection-principal-pin-routes.js";
import {
	type ConnectionRegistrationOwnerRoutesV1,
	registerConnectionRegistrationOwnerRoutesV1,
} from "./http/connection-registration-owner-routes.js";
import {
	type ConversationRoutesDependencies,
	registerConversationRoutes,
} from "./http/conversation-routes.js";
import {
	type DeploymentConfigurationRoutesDependencies,
	registerDeploymentConfigurationRoutes,
} from "./http/deployment-configuration-routes.js";
import {
	type DirectoryRouteDependencies,
	registerDirectoryRoutes,
} from "./http/directory-routes.js";
import {
	type EvaluationAnalysisRoutesV1,
	registerEvaluationAnalysisRoutesV1,
} from "./http/evaluation-analysis-routes.js";
import {
	type EvaluationDataRoutesV1,
	registerEvaluationDataRoutesV1,
} from "./http/evaluation-data-routes.js";
import { registerEvaluationExperimentRoutesV1 } from "./http/evaluation-experiment-routes.js";
import {
	type ExternalServiceAdmin,
	registerExternalServiceRoutes,
} from "./http/external-service-routes.js";
import {
	type FileLimitRoutesDependenciesV1,
	registerFileLimitRoutesV2,
} from "./http/file-limit-routes.js";
import {
	type FileRoutesDependenciesV1,
	registerFileRoutesV1,
} from "./http/file-routes.js";
import {
	type MaintenanceTerminalAccessDependencies,
	registerMaintenanceTerminalAccess,
} from "./http/maintenance-terminal-access.js";
import type { NativeCapabilityInvocationRouteDependenciesV1 } from "./http/native-capability-invocation-routes.js";
import { registerNativeCapabilityInvocationRoutesV1 } from "./http/native-capability-invocation-routes.js";
import {
	type NativeMetadataCurrentRouteDependenciesV1,
	registerNativeMetadataCurrentRoutesV1,
} from "./http/native-metadata-current-routes.js";
import {
	type NativeMetadataRoutesDependenciesV1,
	registerNativeMetadataRoutes,
} from "./http/native-metadata-routes.js";
import { registerObservabilityRoutes } from "./http/observability-routes.js";
import {
	type OperationsResourceRoutesDependenciesV2,
	registerOperationsResourceRoutesV2,
} from "./http/operations-resource-routes.js";
import {
	type OperationsTaskRoutesDependenciesV2,
	registerOperationsTaskRoutesV2,
} from "./http/operations-task-routes.js";
import {
	type PersonalApiCredentialRouteDependencies,
	registerPersonalApiCredentialRoutes,
} from "./http/personal-api-credential-routes.js";
import {
	type PersonalRelayKeyRoutesDependencies,
	registerPersonalRelayKeyRoutes,
} from "./http/personal-relay-key-routes.js";
import { registerRetiredManagementRoutes } from "./http/retired-management-routes.js";
import {
	registerScopedAuditRoutes,
	type ScopedAuditRoutesDependencies,
} from "./http/scoped-audit-routes.js";
import {
	registerSessionAuditRoutes,
	type SessionAuditRoutesDependencies,
} from "./http/session-audit-routes.js";
import {
	registerSkillHubAgentBindingRoutesV1,
	type SkillHubAgentBindingRoutesDependenciesV1,
} from "./http/skill-hub-agent-binding-routes.js";
import {
	registerSkillHubImportRoutesV1,
	type SkillHubImportRoutesDependenciesV1,
} from "./http/skill-hub-import-routes.js";
import {
	registerSkillHubInstallationListRoutesV1,
	type SkillHubInstallationListRoutesDependenciesV1,
} from "./http/skill-hub-installation-list-routes.js";
import {
	registerSkillHubInstallationRoutesV1,
	type SkillHubInstallationRoutesDependenciesV1,
} from "./http/skill-hub-installation-routes.js";
import {
	registerSkillHubProjectContentRoutesV1,
	type SkillHubProjectContentRoutesDependenciesV1,
} from "./http/skill-hub-project-content-routes.js";
import {
	registerSkillHubProjectRoutesV1,
	type SkillHubProjectRoutesDependenciesV1,
} from "./http/skill-hub-project-routes.js";
import {
	registerSkillHubPublicationRoutesV1,
	type SkillHubPublicationRoutesDependenciesV1,
} from "./http/skill-hub-publication-routes.js";
import {
	registerSkillHubReadRoutesV1,
	type SkillHubReadRoutesDependenciesV1,
} from "./http/skill-hub-read-routes.js";
import {
	registerSkillHubReviewRoutesV1,
	type SkillHubReviewRoutesDependenciesV1,
} from "./http/skill-hub-review-routes.js";
import {
	registerSkillHubVersionDetailRoutesV1,
	type SkillHubVersionDetailRoutesDependenciesV1,
} from "./http/skill-hub-version-detail-routes.js";
import {
	registerTaskRoutes,
	type TaskRoutesDependencies,
} from "./http/task-routes.js";
import {
	registerUnknownStopOperationsRoutes,
	type UnknownStopOperationsRouteDependencies,
} from "./http/unknown-stop-operations-routes.js";
import {
	registerUserGovernanceRoutes,
	type UserGovernanceRoutesDependencies,
} from "./http/user-governance-routes.js";
import {
	type ConfigurationRoutesDependencies,
	registerV2ConfigurationRoutes,
} from "./http/v2-configuration-routes.js";
import {
	type ManagementRouteDependencies,
	registerV2ManagementRoutes,
} from "./http/v2-management-routes.js";
import {
	registerWecomReceiptRoutesV1,
	registerWecomRoutesV1,
	type WecomReceiptRoutesDependenciesV1,
	type WecomRoutesDependenciesV1,
} from "./http/wecom-routes.js";
import {
	registerUnavailableWecomBotStatusRouteV2,
	registerWecomSetupRoutesV1,
} from "./http/wecom-setup-routes.js";
import {
	registerWorkspaceSnapshotRoutesV1,
	type WorkspaceSnapshotRouteDependenciesV1,
} from "./http/workspace-snapshot-routes.js";
import { SseResourceTracker } from "./sse-resource-tracker.js";

export const platformApiService = "platform-api";

type ApiObservability = Pick<
	ReturnType<typeof startObservability>,
	"record" | "status"
>;

export interface PlatformAppDependencies {
	readonly connectionRegistrationOwnerReader?: ConnectionRegistrationOwnerRoutesV1;
	readonly dashboardUrl?: string;
	readonly operationsTasks?: OperationsTaskRoutesDependenciesV2["tasks"];
	readonly operations?: OperationsResourceRoutesDependenciesV2["operations"];
	readonly evaluationAnalysis?: EvaluationAnalysisRoutesV1;
	readonly evaluationExperiments?: Parameters<
		typeof registerEvaluationExperimentRoutesV1
	>[1];
	readonly evaluation?: EvaluationDataRoutesV1;
	readonly connectionInstallations?: ConnectionInstallationRouteDependenciesV1;
	readonly connectionInstallationCallback?: ConnectionInstallationCallbackRouteDependenciesV1;
	readonly agentApiCreation?: AgentApiCreationRouteDependencies;
	readonly agentApiLifecycle?: AgentApiLifecycleRouteDependencies;
	readonly agentApplicationGrants?: AgentApplicationGrantRouteDependencies;
	readonly agentUserUseGrants?: AgentUserUseGrantRouteDependencies;
	readonly agentUserManageGrants?: AgentUserManageGrantRouteDependencies;
	readonly applicationCredentialMaterialDelivery?: ApplicationCredentialMaterialRouteDependenciesV1;
	readonly applicationApiCredentials?: Parameters<
		typeof registerApplicationApiCredentialRoutes
	>[1];
	readonly requestScope?: (
		request: Request,
		work: () => Promise<Response>,
	) => Promise<Response>;
	/** Optional deployment-owned platform-identity route for custom Agents. */
	readonly customAgentGateway?: CustomAgentAuthGatewayRouteOptionsV1 & {
		readonly path: string;
	};
	readonly files?: FileRoutesDependenciesV1;
	readonly fileLimits?: FileLimitRoutesDependenciesV1;
	readonly applications?: ApplicationRegistrationRouteDependencies;
	readonly applicationMaterialGrants?: ApplicationMaterialGrantRouteDependencies;
	readonly configuration: ConfigurationRoutesDependencies;
	readonly externalServices?: ExternalServiceAdmin;
	readonly deploymentConfiguration?: DeploymentConfigurationRoutesDependencies;
	readonly conversation: ConversationRoutesDependencies;
	readonly browserHandoffPage?: ReturnType<
		typeof createBrowserHandoffPageClient
	>;
	readonly nativeMetadata?: NativeMetadataRoutesDependenciesV1;
	readonly nativeMetadataCurrent?: NativeMetadataCurrentRouteDependenciesV1;
	readonly nativeCapabilityInvocation?: NativeCapabilityInvocationRouteDependenciesV1;
	readonly tasks?: TaskRoutesDependencies;
	readonly unknownStopOperations?: UnknownStopOperationsRouteDependencies;
	/** §13.5.1 exception items 4/6 operations entry; assembled only with an approved exception. */
	readonly connectionPrincipalPins?: ConnectionPrincipalPinRouteDependenciesV1;
	readonly management: ManagementRouteDependencies;
	readonly personalApiCredentials?: PersonalApiCredentialRouteDependencies;
	readonly agentDefaultRelayKeys?: AgentDefaultRelayKeyRoutesDependencies;
	readonly maintenanceTerminalAccess?: MaintenanceTerminalAccessDependencies;
	readonly agentConnectionAssociations?: AgentConnectionAssociationRoutesDependencies;
	readonly personalRelayKeys?: PersonalRelayKeyRoutesDependencies;
	readonly sessionAudit: SessionAuditRoutesDependencies;
	readonly wecom?: WecomRoutesDependenciesV1;
	readonly wecomReceipts?: WecomReceiptRoutesDependenciesV1;
	readonly wecomSetup?: Parameters<typeof registerWecomSetupRoutesV1>[1];
	readonly wecomApplicationSetup?: Parameters<
		typeof registerWecomSetupRoutesV1
	>[1];
	readonly scopedAudit?: ScopedAuditRoutesDependencies;
	readonly directory?: DirectoryRouteDependencies;
	readonly skillHubRead?: SkillHubReadRoutesDependenciesV1;
	readonly skillHubProjects?: SkillHubProjectRoutesDependenciesV1;
	readonly skillHubProjectContent?: SkillHubProjectContentRoutesDependenciesV1;
	readonly skillHubInstallations?: SkillHubInstallationRoutesDependenciesV1;
	readonly skillHubInstallationList?: SkillHubInstallationListRoutesDependenciesV1;
	readonly skillHubPublication?: SkillHubPublicationRoutesDependenciesV1;
	readonly skillHubReview?: SkillHubReviewRoutesDependenciesV1;
	readonly skillHubVersionDetail?: SkillHubVersionDetailRoutesDependenciesV1;
	readonly skillHubAgentBindings?: SkillHubAgentBindingRoutesDependenciesV1;
	readonly skillHubImport?: SkillHubImportRoutesDependenciesV1;
	readonly userGovernance?: UserGovernanceRoutesDependencies;
	readonly workspaceSnapshots?: WorkspaceSnapshotRouteDependenciesV1;
}

export function createPlatformHealthApp(observability?: ApiObservability) {
	const app = new Hono();
	if (observability) app.use("*", createHttpObservability(observability));
	app.onError((error, context) => {
		const protocol =
			error instanceof HttpProtocolError
				? error
				: new HttpProtocolError(
						"INTERNAL_ERROR",
						requestMetadata(context.req.raw).traceId,
					);
		return context.json(protocol.body, protocol.status);
	});

	app.get("/healthz", (context) =>
		context.json({
			service: platformApiService,
			status: "ok",
			...(observability ? { observability: observability.status() } : {}),
		}),
	);
	return app;
}

export function createPlatformApp(
	dependencies: PlatformAppDependencies,
	observability?: ApiObservability,
	sseResources = new SseResourceTracker(),
) {
	const app = createPlatformHealthApp(observability);
	if (dependencies.connectionRegistrationOwnerReader)
		registerConnectionRegistrationOwnerRoutesV1(
			app,
			dependencies.connectionRegistrationOwnerReader,
		);
	const requestScope = dependencies.requestScope;
	if (requestScope)
		app.use("*", async (context, next) => {
			context.res = await requestScope(context.req.raw, async () => {
				await next();
				if (context.error && context.res.status >= 500) throw context.error;
				return context.res;
			});
			return context.res;
		});
	registerObservabilityRoutes(app, {
		...(dependencies.dashboardUrl
			? { dashboardUrl: dependencies.dashboardUrl }
			: {}),
		identity: dependencies.sessionAudit.identity,
		...(observability ? { observability } : {}),
	});
	registerOperationsTaskRoutesV2(app, {
		identity: dependencies.sessionAudit.identity,
		...(dependencies.operationsTasks
			? { tasks: dependencies.operationsTasks }
			: {}),
	});
	registerOperationsResourceRoutesV2(app, {
		identity: dependencies.sessionAudit.identity,
		...(dependencies.operations ? { operations: dependencies.operations } : {}),
	});
	if (dependencies.customAgentGateway)
		registerCustomAgentAuthGatewayRoutesV1(
			app,
			dependencies.customAgentGateway,
		);
	if (dependencies.wecomSetup)
		registerWecomSetupRoutesV1(app, dependencies.wecomSetup);
	else
		registerUnavailableWecomBotStatusRouteV2(app, dependencies.configuration);
	if (dependencies.wecomApplicationSetup)
		registerWecomSetupRoutesV1(app, {
			...dependencies.wecomApplicationSetup,
			application: true,
		});
	if (dependencies.wecom) registerWecomRoutesV1(app, dependencies.wecom);
	else if (dependencies.wecomReceipts)
		registerWecomReceiptRoutesV1(app, dependencies.wecomReceipts);
	registerRetiredManagementRoutes(app);
	if (dependencies.userGovernance)
		registerUserGovernanceRoutes(app, dependencies.userGovernance);
	if (dependencies.connectionInstallations)
		registerConnectionInstallationRoutesV1(
			app,
			dependencies.connectionInstallations,
		);
	if (dependencies.connectionInstallationCallback)
		registerConnectionInstallationCallbackRoutesV1(
			app,
			dependencies.connectionInstallationCallback,
		);
	if (dependencies.personalRelayKeys)
		registerPersonalRelayKeyRoutes(app, dependencies.personalRelayKeys);
	if (dependencies.agentDefaultRelayKeys)
		registerAgentDefaultRelayKeyRoutes(app, dependencies.agentDefaultRelayKeys);
	if (dependencies.maintenanceTerminalAccess)
		registerMaintenanceTerminalAccess(
			app,
			dependencies.maintenanceTerminalAccess,
		);
	if (dependencies.agentConnectionAssociations)
		registerAgentConnectionAssociationRoutes(
			app,
			dependencies.agentConnectionAssociations,
		);
	registerV2ManagementRoutes(app, dependencies.management);
	if (dependencies.workspaceSnapshots)
		registerWorkspaceSnapshotRoutesV1(app, dependencies.workspaceSnapshots);
	if (dependencies.agentApiCreation)
		registerAgentApiCreationRoutes(app, dependencies.agentApiCreation);
	if (dependencies.agentApplicationGrants)
		registerAgentApplicationGrantRoutes(
			app,
			dependencies.agentApplicationGrants,
		);
	if (dependencies.agentUserUseGrants)
		registerAgentUserUseGrantRoutes(app, dependencies.agentUserUseGrants);
	if (dependencies.agentUserManageGrants)
		registerAgentUserManageGrantRoutes(app, dependencies.agentUserManageGrants);
	if (dependencies.agentApiLifecycle)
		registerAgentApiLifecycleRoutes(app, dependencies.agentApiLifecycle);
	if (dependencies.applications)
		registerApplicationRegistrationRoutes(app, dependencies.applications);
	registerEvaluationDataRoutesV1(app, dependencies.evaluation);
	registerEvaluationExperimentRoutesV1(app, dependencies.evaluationExperiments);
	registerEvaluationAnalysisRoutesV1(app, dependencies.evaluationAnalysis);
	if (dependencies.applicationCredentialMaterialDelivery)
		registerApplicationCredentialMaterialRoutesV1(
			app,
			dependencies.applicationCredentialMaterialDelivery,
		);
	if (dependencies.applicationApiCredentials)
		registerApplicationApiCredentialRoutes(
			app,
			dependencies.applicationApiCredentials,
		);
	if (dependencies.applicationMaterialGrants)
		registerApplicationMaterialGrantRoutes(
			app,
			dependencies.applicationMaterialGrants,
		);
	if (dependencies.personalApiCredentials)
		registerPersonalApiCredentialRoutes(
			app,
			dependencies.personalApiCredentials,
		);
	registerV2ConfigurationRoutes(app, dependencies.configuration);
	if (dependencies.externalServices)
		registerExternalServiceRoutes(
			app,
			dependencies.management.identity,
			dependencies.externalServices,
		);
	if (dependencies.deploymentConfiguration)
		registerDeploymentConfigurationRoutes(
			app,
			dependencies.deploymentConfiguration,
		);
	if (dependencies.fileLimits)
		registerFileLimitRoutesV2(app, dependencies.fileLimits);
	if (dependencies.browserHandoffPage)
		registerBrowserHandoffPageRoute(app, {
			page: dependencies.browserHandoffPage,
			identity: dependencies.conversation.identity,
			authorization: dependencies.conversation.authorization,
		});
	registerConversationRoutes(app, {
		...dependencies.conversation,
		files: dependencies.files,
		sseResources,
	});
	if (dependencies.nativeMetadata)
		registerNativeMetadataRoutes(app, dependencies.nativeMetadata);
	if (dependencies.nativeMetadataCurrent)
		registerNativeMetadataCurrentRoutesV1(
			app,
			dependencies.nativeMetadataCurrent,
		);
	if (dependencies.nativeCapabilityInvocation)
		registerNativeCapabilityInvocationRoutesV1(
			app,
			dependencies.nativeCapabilityInvocation,
		);
	if (dependencies.tasks)
		registerTaskRoutes(app, {
			...dependencies.tasks,
			...(observability ? { observability } : {}),
			sseResources,
		});
	if (dependencies.unknownStopOperations)
		registerUnknownStopOperationsRoutes(
			app,
			dependencies.unknownStopOperations,
		);
	if (dependencies.connectionPrincipalPins)
		registerConnectionPrincipalPinRoutesV1(
			app,
			dependencies.connectionPrincipalPins,
		);
	registerSessionAuditRoutes(app, {
		...dependencies.sessionAudit,
		...(observability ? { observability } : {}),
	});
	if (dependencies.scopedAudit)
		registerScopedAuditRoutes(app, {
			...dependencies.scopedAudit,
			...(observability ? { observability } : {}),
		});
	if (dependencies.directory)
		registerDirectoryRoutes(app, dependencies.directory);
	if (dependencies.files) registerFileRoutesV1(app, dependencies.files);
	if (dependencies.skillHubRead)
		registerSkillHubReadRoutesV1(app, dependencies.skillHubRead);
	if (dependencies.skillHubProjects)
		registerSkillHubProjectRoutesV1(app, dependencies.skillHubProjects);
	if (dependencies.skillHubProjectContent)
		registerSkillHubProjectContentRoutesV1(
			app,
			dependencies.skillHubProjectContent,
		);
	if (dependencies.skillHubInstallations)
		registerSkillHubInstallationRoutesV1(
			app,
			dependencies.skillHubInstallations,
		);
	if (dependencies.skillHubInstallationList)
		registerSkillHubInstallationListRoutesV1(
			app,
			dependencies.skillHubInstallationList,
		);
	if (dependencies.skillHubPublication)
		registerSkillHubPublicationRoutesV1(app, dependencies.skillHubPublication);
	if (dependencies.skillHubReview)
		registerSkillHubReviewRoutesV1(app, dependencies.skillHubReview);
	if (dependencies.skillHubVersionDetail)
		registerSkillHubVersionDetailRoutesV1(
			app,
			dependencies.skillHubVersionDetail,
		);
	if (dependencies.skillHubAgentBindings)
		registerSkillHubAgentBindingRoutesV1(
			app,
			dependencies.skillHubAgentBindings,
		);
	if (dependencies.skillHubImport)
		registerSkillHubImportRoutesV1(app, dependencies.skillHubImport);
	return app;
}
