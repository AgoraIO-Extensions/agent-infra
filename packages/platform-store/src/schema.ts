import {
	agentApplications,
	agentAvailability,
	agentConfigurationRevisions,
	agentMaintenanceSshGrants,
	agentManagementHistory,
	agentOwners,
	agents,
	platformSecretRecords,
	retiredSecretWrappingKeys,
	secretKeyRotations,
	workloadReconciliations,
} from "./schema-agents";
import {
	fileLimitDeclarations,
	fileReconciliation,
	platformFileAccesses,
	platformFiles,
	wecomConnections,
	wecomConversationBusyModes,
	wecomConversationPredecessors,
	wecomConversationRotations,
	wecomReceiptMedia,
	wecomReceipts,
	wecomSetupSessions,
} from "./schema-channels-files";
import {
	connectionHistoricalRevocationReceipts,
	connectionHistoricalRevocationTrust,
	connectionInstallationAuthorizations,
	connectionInstallationCommands,
	connectionManualInstallations,
	connectionManualInstallPermits,
	connectionPrincipalPinReceipts,
	connectionPrincipalPins,
} from "./schema-connection-installation.js";
import {
	connectionAssociationGenerations,
	connectionConsumerDisables,
	connectionConsumerRegistrations,
	connectionHostSupplies,
	connectionMachineClientBindings,
	connectionManualAssociations,
} from "./schema-connection-registration.js";
import {
	conversationAuditEvents,
	conversationEvents,
	conversationExecutions,
	conversationMessages,
	conversationStops,
	conversations,
} from "./schema-conversations";
import {
	agentPersonalRuntimeBindings,
	agentRelaySelections,
	externalServiceQueries,
	externalServices,
	externalServiceVersions,
	personalRelaySelections,
	runtimeTargetRegistrations,
} from "./schema-external-services";
import {
	agentPrincipalGrants,
	apiCredentialDeliveryGrants,
	ldapIdentityIds,
	oidcEmployeeAccounts,
	oidcLoginTransactions,
	oidcLogoutReceipts,
	platformApiCredentials,
	platformApplications,
	platformUserDisables,
} from "./schema-identities";
import {
	auditEvents,
	conversationGenerationTombstones,
	idempotencyRecords,
	outboxItems,
	persistedEvents,
	taskAuthorizationRecords,
	taskControlRecords,
} from "./schema-operations";
import {
	operationsResourceIdentities,
	operationsResourceSnapshots,
} from "./schema-operations-resources";
import { relayKeySubjects, relayKeyVersions } from "./schema-relay-keys";

export {
	agentPersonalRuntimeBindings,
	agentRelaySelections,
	externalServiceQueries,
	externalServices,
	externalServiceVersions,
	personalRelaySelections,
	runtimeTargetRegistrations,
} from "./schema-external-services";

import { runtimeSafetyEvidence } from "./schema-runtime-safety-evidence";
import {
	templatePublicationCatalog,
	templatePublicationNonces,
	templatePublications,
	templatePublicationTargets,
} from "./schema-template-publications.js";

export {
	operationsResourceIdentities,
	operationsResourceSnapshots,
} from "./schema-operations-resources";
export * from "./schema-template-publications.js";

import { sessionRecoveryWriterObservations } from "./schema-session-recovery-writers.js";
import {
	sessionSandboxBudgets,
	sessionSandboxExecutorPromotions,
	sessionSandboxReserves,
	sessionSandboxResourceCharges,
} from "./schema-session-sandbox-reserves.js";
import { browserSessions } from "./schema-sessions";
import {
	workspaceSnapshotBindings,
	workspaceSnapshots,
	workspaceSnapshotUploadAdmissions,
	workspaceSnapshotUploadObjects,
	workspaceSnapshotUploadReservations,
} from "./schema-workspace-snapshots";

export {
	connectionHistoricalRevocationReceipts,
	connectionHistoricalRevocationTrust,
	connectionInstallationAuthorizations,
	connectionInstallationCommands,
	connectionManualInstallations,
	connectionManualInstallPermits,
	connectionPrincipalPinReceipts,
	connectionPrincipalPins,
} from "./schema-connection-installation.js";
export {
	connectionAssociationGenerations,
	connectionConsumerDisables,
	connectionConsumerRegistrations,
	connectionHostSupplies,
	connectionMachineClientBindings,
	connectionManualAssociations,
} from "./schema-connection-registration.js";

import {
	skillHubAgentBindings,
	skillHubInstallations,
	skillHubProjectContents,
	skillHubSkills,
	skillHubVersions,
} from "./schema-skill-hub";

export {
	agentApplications,
	agentAvailability,
	agentConfigurationRevisions,
	agentMaintenanceSshGrants,
	agentManagementHistory,
	agentOwners,
	agents,
	platformSecretRecords,
	retiredSecretWrappingKeys,
	secretKeyRotations,
	workloadReconciliations,
} from "./schema-agents";
export {
	fileLimitDeclarations,
	fileReconciliation,
	platformFileAccesses,
	platformFiles,
	wecomConnections,
	wecomConversationBusyModes,
	wecomConversationPredecessors,
	wecomConversationRotations,
	wecomReceiptMedia,
	wecomReceipts,
	wecomSetupSessions,
} from "./schema-channels-files";
export {
	agentAvailabilityTargetType,
	agentDesiredState,
	agentFailureCode,
	agentManagementOperation,
	agentManagementStatus,
	agentManagementSubjectType,
	agentServiceAvailability,
	auditOutcome,
	conversationExecutionStatus,
	conversationMessageStatus,
	conversationStatus,
	conversationStopStatus,
	idempotencyStatus,
	outboxStatus,
	platformSchema,
	platformStatusValues,
	secretKeyRotationState,
} from "./schema-common";
export {
	conversationAuditEvents,
	conversationEvents,
	conversationExecutions,
	conversationMessages,
	conversationStops,
	conversations,
} from "./schema-conversations";
export {
	agentPrincipalGrants,
	apiCredentialDeliveryGrants,
	ldapIdentityIds,
	oidcEmployeeAccounts,
	oidcLoginTransactions,
	oidcLogoutReceipts,
	platformApiCredentials,
	platformApplications,
	platformUserDisables,
} from "./schema-identities";
export {
	auditEvents,
	conversationGenerationTombstones,
	idempotencyRecords,
	outboxItems,
	persistedEvents,
	taskAuthorizationRecords,
	taskControlRecords,
} from "./schema-operations";
export { relayKeySubjects, relayKeyVersions } from "./schema-relay-keys";
export { runtimeSafetyEvidence } from "./schema-runtime-safety-evidence";
export { browserSessions } from "./schema-sessions";
export {
	skillHubAgentBindings,
	skillHubInstallations,
	skillHubProjectContents,
	skillHubSkills,
	skillHubVersions,
} from "./schema-skill-hub";
export {
	workspaceSnapshotBindings,
	workspaceSnapshots,
	workspaceSnapshotUploadAdmissions,
	workspaceSnapshotUploadObjects,
	workspaceSnapshotUploadReservations,
} from "./schema-workspace-snapshots";

import {
	evaluationDatasets,
	evaluationDerivedObjects,
	evaluationExperiments,
	evaluationGrants,
	evaluationPolicies,
	evaluationSampleTasks,
	evaluationScoreIntents,
	evaluationScoreReviews,
	evaluationVersions,
	taskFeedback,
} from "./schema-evaluation.js";

export const platformInfrastructureTables = [
	templatePublicationTargets,
	templatePublicationCatalog,
	templatePublicationNonces,
	templatePublications,
	connectionConsumerRegistrations,
	connectionConsumerDisables,
	connectionHostSupplies,
	connectionMachineClientBindings,
	connectionManualAssociations,
	connectionAssociationGenerations,
	evaluationExperiments,
	evaluationSampleTasks,
	evaluationScoreIntents,
	evaluationScoreReviews,
	evaluationDerivedObjects,
	evaluationDatasets,
	evaluationGrants,
	evaluationPolicies,
	evaluationVersions,
	taskFeedback,
	connectionHistoricalRevocationReceipts,
	connectionHistoricalRevocationTrust,
	connectionInstallationAuthorizations,
	connectionInstallationCommands,
	connectionManualInstallations,
	connectionPrincipalPins,
	connectionPrincipalPinReceipts,
	connectionManualInstallPermits,
	platformUserDisables,
	ldapIdentityIds,
	oidcEmployeeAccounts,
	oidcLoginTransactions,
	oidcLogoutReceipts,
	browserSessions,
	agentPrincipalGrants,
	apiCredentialDeliveryGrants,
	platformApiCredentials,
	platformApplications,
	relayKeySubjects,
	relayKeyVersions,
	workloadReconciliations,
	agents,
	agentApplications,
	agentMaintenanceSshGrants,
	agentConfigurationRevisions,
	platformSecretRecords,
	secretKeyRotations,
	retiredSecretWrappingKeys,
	agentOwners,
	agentAvailability,
	agentManagementHistory,
	conversations,
	conversationExecutions,
	sessionSandboxAllocations,
	sessionRecoveryWriterObservations,
	sessionSandboxBudgets,
	sessionSandboxReserves,
	sessionSandboxResourceCharges,
	sessionSandboxExecutorPromotions,
	taskAuthorizationRecords,
	operationsResourceSnapshots,
	operationsResourceIdentities,
	taskControlRecords,
	conversationGenerationTombstones,
	conversationMessages,
	conversationStops,
	conversationAuditEvents,
	conversationEvents,
	outboxItems,
	auditEvents,
	idempotencyRecords,
	persistedEvents,
	wecomReceipts,
	wecomReceiptMedia,
	wecomConnections,
	wecomConversationRotations,
	wecomConversationPredecessors,
	wecomConversationBusyModes,
	wecomSetupSessions,
	platformFiles,
	platformFileAccesses,
	fileLimitDeclarations,
	fileReconciliation,
	skillHubSkills,
	skillHubVersions,
	skillHubInstallations,
	skillHubAgentBindings,
	skillHubProjectContents,
	workspaceSnapshotUploadReservations,
	workspaceSnapshotUploadObjects,
	workspaceSnapshots,
	workspaceSnapshotBindings,
	workspaceSnapshotUploadAdmissions,
	agentPersonalRuntimeBindings,
	agentRelaySelections,
	runtimeTargetRegistrations,
	personalRelaySelections,
	externalServiceQueries,
	externalServices,
	externalServiceVersions,
	runtimeSafetyEvidence,
] as const;

import { sessionSandboxAllocations } from "./schema-session-sandboxes";

export {
	evaluationDatasets,
	evaluationDerivedObjects,
	evaluationExperiments,
	evaluationGrants,
	evaluationPolicies,
	evaluationSampleTasks,
	evaluationScoreIntents,
	evaluationScoreReviews,
	evaluationVersions,
	taskFeedback,
} from "./schema-evaluation.js";
export * from "./schema-session-sandbox-reserves.js";
export { sessionSandboxAllocations } from "./schema-session-sandboxes";
export { sessionRecoveryWriterObservations };
