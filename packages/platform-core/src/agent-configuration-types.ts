import type { TemplatePublicationCommitV1 } from "@agent-infra/contracts/pilot";
import type {
	AgentDefaultRelayKeyBindingV1,
	AgentDefaultRelayKeyDependenciesV1,
} from "./agent-default-relay-key.js";
import type {
	AgentManagementActorContextV1,
	AgentManagementStateV1,
} from "./agent-management.js";
import type { AutomaticTemplatePublicationAuthorizationPortV1 } from "./automatic-template-publication.js";
import type {
	PendingSecretRecordAttachmentResolverV1,
	PendingSecretRecordAttachmentsV1,
} from "./secret-record-attachments.js";
import type { SkillHubAgentBindingWriteV1 } from "./skill-hub-agent-binding.js";

export interface WorkspaceSnapshotBindingV1 {
	readonly snapshotId: string;
	readonly name: string;
}

export type AgentConfigurationSourceV1 =
	| {
			readonly kind: "standard";
			readonly templateId: string;
			readonly imageDigest: string;
			readonly admissionRevision: string;
			readonly allowedEnvironmentKeys: readonly string[];
			readonly allowedSecretKeys: readonly string[];
			readonly platformManagedKeys: readonly string[];
			readonly connectionEnabled: boolean;
	  }
	| {
			readonly kind: "custom";
			readonly imageDigest: string;
			readonly admissionRevision: string;
			readonly interactionMode: "self-managed" | "platform-adapter";
			readonly identityResponsibility?: "self-managed" | "platform-managed";
			readonly connectionEnabled: boolean;
			readonly workspaceSnapshots?: readonly WorkspaceSnapshotBindingV1[];
	  }
	| {
			readonly kind: "custom";
			readonly imageDigest: string;
			readonly admissionRevision: string;
			readonly interactionMode: "self-managed";
			readonly identityResponsibility: "self-managed";
			readonly connectionEnabled: false;
			readonly manifest: string;
			readonly workspaceSnapshots?: readonly WorkspaceSnapshotBindingV1[];
	  };

export interface AgentConfigurationSecretMetadataV1 {
	readonly secretId: string;
	readonly version: number;
	readonly isSet: true;
}

export interface AgentConfigurationModelOptionV1 {
	readonly optionId: string;
	readonly endpointId: string;
	readonly modelId: string;
	readonly reasoningLevels: readonly string[];
	readonly credential: AgentConfigurationSecretMetadataV1;
}

export interface AgentConfigurationModelV1 {
	readonly catalogRevision: string;
	readonly options: readonly AgentConfigurationModelOptionV1[];
	readonly defaultOptionId: string;
	readonly defaultReasoningLevel: string;
}

export interface AgentConfigurationRecordV2 {
	readonly schemaVersion: 2;
	readonly agentId: string;
	readonly revision: number;
	readonly source: AgentConfigurationSourceV1;
	readonly modelConfiguration: AgentConfigurationModelV1 | null;
	readonly environment: readonly {
		readonly name: string;
		readonly value: string;
	}[];
	readonly secrets: readonly {
		readonly name: string;
		readonly secretId: string;
		readonly version: number;
		readonly isSet: true;
	}[];
	readonly channels: readonly {
		readonly kind: "wecom_bot" | "wecom_app";
		readonly bindingReference: string;
	}[];
	readonly channelRevision: string;
}

/** Configuration V3 selects models; Relay Keys are separately bound per Execution. */
export type AgentConfigurationModelOptionV2 = Omit<
	AgentConfigurationModelOptionV1,
	"credential"
>;
export interface AgentConfigurationModelV2
	extends Omit<AgentConfigurationModelV1, "options"> {
	readonly options: readonly AgentConfigurationModelOptionV2[];
}
export interface AgentConfigurationRecordV3
	extends Omit<
		AgentConfigurationRecordV2,
		"schemaVersion" | "modelConfiguration" | "source"
	> {
	readonly schemaVersion: 3;
	readonly source: Extract<AgentConfigurationSourceV1, { kind: "standard" }>;
	readonly modelConfiguration: AgentConfigurationModelV2;
}
export type AgentConfigurationRecord =
	| AgentConfigurationRecordV2
	| AgentConfigurationRecordV3;

/** Historical persisted shape; never a current policy or new write. */
export interface AgentConfigurationRecordV1
	extends Omit<AgentConfigurationRecordV2, "schemaVersion"> {
	readonly schemaVersion: 1;
	readonly actions: readonly AgentConfigurationActionV1[];
	readonly actionSetRevision: string;
}

export interface AgentConfigurationActionV1 {
	readonly providerId: string;
	readonly actionId: string;
	readonly actionVersion: string;
}

export type AgentConfigurationChannelKindV1 = "wecom_bot" | "wecom_app";

export type AgentConfigurationChannelChangeV1 =
	| {
			readonly kind: AgentConfigurationChannelKindV1;
			readonly enabled: true;
			readonly bindingReference: string;
	  }
	| {
			readonly kind: AgentConfigurationChannelKindV1;
			readonly enabled: false;
	  };

export interface AgentConfigurationModelOptionInputV1 {
	readonly optionId: string;
	readonly endpointId: string;
	readonly modelId: string;
	readonly reasoningLevels: readonly string[];
	readonly replaceCredential: boolean;
}

export type AgentConfigurationSourceSelectionV1 =
	| {
			readonly kind: "standard";
			readonly templateId: string;
			readonly templateRevision?: string;
	  }
	| {
			readonly kind: "custom";
			readonly imageReference: string;
			readonly interactionMode: "self-managed";
			readonly identityResponsibility: "self-managed" | "platform-managed";
			readonly workspaceSnapshots?: readonly WorkspaceSnapshotBindingV1[];
	  }
	| {
			readonly kind: "custom";
			readonly manifest: string;
			readonly interactionMode: "self-managed";
			readonly identityResponsibility: "self-managed";
			readonly workspaceSnapshots?: readonly WorkspaceSnapshotBindingV1[];
	  }
	| {
			readonly kind: "custom";
			readonly imageReference: string;
			readonly interactionMode: "platform-adapter";
			readonly workspaceSnapshots?: readonly WorkspaceSnapshotBindingV1[];
	  };

export interface AgentConfigurationModelInputV1 {
	readonly options: readonly AgentConfigurationModelOptionInputV1[];
	readonly defaultOptionId: string;
	readonly defaultReasoningLevel: string;
}

export interface AgentConfigurationModelInputV2
	extends Omit<AgentConfigurationModelInputV1, "options"> {
	readonly options: readonly AgentConfigurationModelOptionV2[];
}

export interface AgentConfigurationSecretReplacementInputV1 {
	readonly name: string;
	readonly replace: true;
}

export type AgentConfigurationAccessTargetV1 =
	| { readonly kind: "user"; readonly userId: string }
	| { readonly kind: "organization"; readonly organizationId: string }
	| { readonly kind: "application"; readonly applicationId: string };

export interface AgentConfigurationAuthorityContextV1 {
	readonly schemaVersion: 1;
	readonly users: readonly {
		readonly userId: string;
		readonly accountStatus: "active" | "disabled" | "revoked";
	}[];
	readonly organizationIds: readonly string[];
}

export interface AgentConfigurationAccessAuthorityV1 {
	readonly state: AgentManagementStateV1;
	readonly actorContext: AgentManagementActorContextV1;
	readonly authorityContext: AgentConfigurationAuthorityContextV1;
}

export interface InitialAgentConfigurationCommandV2 {
	readonly schemaVersion: 2;
	readonly agentId: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly coOwnerIds: readonly string[];
	readonly availability: readonly AgentConfigurationAccessTargetV1[];
	readonly source: AgentConfigurationSourceSelectionV1;
	readonly modelConfiguration?: AgentConfigurationModelInputV1;
	readonly environment: readonly {
		readonly name: string;
		readonly value: string;
	}[];
	readonly secrets: readonly AgentConfigurationSecretReplacementInputV1[];
	readonly channels: readonly AgentConfigurationChannelChangeV1[];
}

export interface InitialAgentConfigurationCommandV3
	extends Omit<
		InitialAgentConfigurationCommandV2,
		"schemaVersion" | "source" | "modelConfiguration"
	> {
	readonly schemaVersion: 3;
	readonly source: Extract<
		AgentConfigurationSourceSelectionV1,
		{ kind: "standard" }
	>;
	readonly modelConfiguration: AgentConfigurationModelInputV2;
}
export type InitialAgentConfigurationCommand =
	| InitialAgentConfigurationCommandV2
	| InitialAgentConfigurationCommandV3;

export interface AdmittedInitialAgentConfigurationV1 {
	readonly schemaVersion: 1;
	readonly authorizationRevision: string;
	readonly configuration: AgentConfigurationRecord;
	readonly ownerIds: readonly string[];
	readonly availability: readonly AgentConfigurationAccessTargetV1[];
}

export interface InitialAgentConfigurationAdmissionHandleV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly actorId: string;
	complete(): Promise<AdmittedInitialAgentConfigurationV1>;
}

export interface UpdateAgentConfigurationCommandV2 {
	readonly schemaVersion: 2;
	readonly agentId: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
	readonly changes: {
		readonly coOwnerIds?: readonly string[];
		/** User and organization entries only; application entries stay as they are. */
		readonly availability?: readonly AgentConfigurationAccessTargetV1[];
		/**
		 * The whole set of application entries in the same scope (Spec §9.2.2),
		 * bound to the management revision the caller read it at: a changed
		 * revision is stale, so concurrent entries are never overwritten.
		 * Omitted keeps the current application entries.
		 */
		readonly applicationAvailability?: {
			readonly expectedManagementRevision: number;
			readonly applicationIds: readonly string[];
		};
		readonly source?: AgentConfigurationSourceSelectionV1;
		readonly modelConfiguration?: AgentConfigurationModelInputV1;
		readonly environment?: readonly {
			readonly name: string;
			readonly value: string;
		}[];
		readonly secrets?: readonly AgentConfigurationSecretReplacementInputV1[];
		readonly channels?: readonly AgentConfigurationChannelChangeV1[];
	};
}

export interface UpdateAgentConfigurationCommandV3
	extends Omit<UpdateAgentConfigurationCommandV2, "schemaVersion" | "changes"> {
	readonly schemaVersion: 3;
	readonly expectedConfigurationRevision: number;
	readonly expectedKeyVersion: number | null;
	readonly defaultRelayKey: string;
	readonly changes: Omit<
		UpdateAgentConfigurationCommandV2["changes"],
		"modelConfiguration"
	> & {
		readonly modelConfiguration: AgentConfigurationModelInputV2;
	};
}

/** Key-managed model update bound to an already persisted Relay Key version. */
export interface UpdateAgentConfigurationCommandV4
	extends Omit<
		UpdateAgentConfigurationCommandV3,
		"schemaVersion" | "defaultRelayKey"
	> {
	readonly schemaVersion: 4;
	readonly expectedKeyVersion: number;
}

export interface AgentConfigurationRelayKeyAttachmentV1 {
	readonly expectedVersion: number | null;
	readonly encrypt: (
		binding: AgentDefaultRelayKeyBindingV1,
	) => unknown | Promise<unknown>;
}

export interface LegacyUpdateAgentConfigurationCommandV1
	extends Omit<UpdateAgentConfigurationCommandV2, "schemaVersion" | "changes"> {
	readonly schemaVersion: 1;
	readonly changes: UpdateAgentConfigurationCommandV2["changes"] & {
		readonly actions?: readonly AgentConfigurationActionV1[];
	};
}

export interface UpgradeCustomAgentImageCommandV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly imageReference: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
}

export interface UpgradeCustomAgentManifestCommandV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly manifest: string;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
}

/** An immutable, deployment-owned publication target; never an Owner update intent. */
export interface StandardTemplateReleaseTargetV1 {
	readonly schemaVersion: 1;
	readonly releaseId: string;
	readonly agentId: string;
	readonly templateId: string;
	readonly expectedConfigurationRevision: number;
	readonly expectedImageDigest: string;
	readonly targetImageDigest: string;
}

export interface ReleaseStandardTemplateCommandV1 {
	readonly schemaVersion: 1;
	readonly target: StandardTemplateReleaseTargetV1;
	readonly idempotencyKey: string;
	readonly requestId: string;
	readonly traceId: string;
}

export interface StandardTemplateReleaseAuthorizationV1 {
	readonly expiresAtMs?: number;
	readonly schemaVersion: 1;
	readonly status: "admitted";
	readonly intent: "standard_template.release_to_agent";
	readonly target: StandardTemplateReleaseTargetV1;
	readonly actorId: string;
	readonly accountStatus: "active";
	readonly isAdministrator: true;
	readonly identityRevision: string;
	readonly deploymentRevision: string;
	readonly authorizationRevision: string;
}

export interface StandardTemplateReleaseAuthorizationPortV1 {
	/** Reload the deployment-owned binding locally while the configuration transaction holds its locks. */
	isDeploymentBindingCurrent?(
		approval: StandardTemplateReleaseAuthorizationV1,
		traceId: string,
	): Promise<boolean>;
	authorize(input: {
		readonly schemaVersion: 1;
		readonly intent: "standard_template.release_to_agent";
		readonly target: StandardTemplateReleaseTargetV1;
		readonly actorId: string;
		readonly requestId: string;
		readonly traceId: string;
	}): Promise<
		| StandardTemplateReleaseAuthorizationV1
		| { readonly schemaVersion: 1; readonly status: "rejected" }
	>;
}

export interface AgentConfigurationActorContextV1 {
	readonly schemaVersion: 1;
	readonly actorId: string;
	readonly rawRequestDigest: string;
	/** Server-resolved Owner identity before saved-model verification. */
	readonly identityRevision?: string;
}

export type AgentConfigurationChangedFieldV1 =
	| "defaultRelayKey"
	| "source"
	| "environment"
	| "modelConfiguration"
	| "secrets"
	| "actions"
	| "channels"
	| "owners"
	| "availability"
	| "skills";

export interface AgentConfigurationAccessPlanV1 {
	readonly schemaVersion: 1;
	readonly fragmentType: "agent_access";
	readonly agentId: string;
	readonly expectedRevision: number;
	readonly ownerIds: readonly string[];
	readonly availability: readonly AgentConfigurationAccessTargetV1[];
}

export interface AgentConfigurationResultV1 {
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly revision: number;
	readonly changedFields: readonly AgentConfigurationChangedFieldV1[];
}

export interface AgentConfigurationWritePlanV1 {
	readonly manualRelease?: {
		readonly releaseId: string;
		readonly deploymentRevision: string;
	};
	readonly releaseExpiresAtMs?: number;
	readonly automaticPublication?: TemplatePublicationCommitV1;
	readonly schemaVersion: 1;
	readonly agentId: string;
	readonly baseRevision: number;
	readonly nextRevision: number;
	readonly expectedManagementRevision: number | null;
	readonly expectedAuthorizationRevision: string;
	readonly nextAuthorizationRevision: string;
	/** Version of the existing default Key used to verify a saved-model update. */
	readonly expectedDefaultRelayKeyVersion?: number;
	readonly configuration: AgentConfigurationRecord;
	/** Skill bindings are committed in the same configuration CAS transaction. */
	readonly skillBindings?: SkillHubAgentBindingWriteV1;
	readonly accessUpdate: AgentConfigurationAccessPlanV1 | null;
	readonly result: AgentConfigurationResultV1;
	readonly idempotency: {
		readonly key: string;
		readonly requestDigest: string;
		readonly scopeType?: string;
		readonly commandType?: string;
	};
	readonly outboxIntent: {
		readonly operation: "agent.configuration.revised.v1";
		readonly payload: {
			readonly schemaVersion: 1;
			readonly agentId: string;
			readonly baseRevision: number;
			readonly configurationRevision: number;
			readonly changedFields: readonly AgentConfigurationChangedFieldV1[];
		};
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
	} | null;
	readonly auditEvent: {
		readonly action: "agent.configuration.revised" | "agent.access.updated";
		readonly actorId: string;
		readonly agentId: string;
		readonly subjectType: "agent";
		readonly subjectId: string;
		readonly changedFields: readonly AgentConfigurationChangedFieldV1[];
		readonly traceId: string;
		readonly requestId: string;
		readonly occurredAt: Date;
	};
}

export interface AgentConfigurationTransactionPortV1 {
	read(input: {
		readonly schemaVersion: 1;
		readonly agentId: string;
		readonly actorId: string;
		readonly idempotencyKey: string;
		readonly requestDigest: string;
		readonly scopeType?: string;
		readonly commandType?: string;
	}): Promise<
		| {
				readonly outcome: "ready";
				readonly record: {
					readonly schemaVersion: 1;
					readonly configuration: AgentConfigurationRecord;
					readonly authorizationRevision: string;
				};
		  }
		| { readonly outcome: "missing" }
		| {
				readonly outcome: "replayed";
				readonly result: AgentConfigurationResultV1;
		  }
		| { readonly outcome: "idempotency_conflict" }
	>;
	commit(
		plan: AgentConfigurationWritePlanV1,
		attachments?: PendingSecretRecordAttachmentsV1,
		defaultRelayKey?: AgentConfigurationRelayKeyAttachmentV1,
		checkManualReleaseBinding?: () => Promise<boolean>,
	): Promise<
		| {
				readonly outcome: "committed";
				readonly result: AgentConfigurationResultV1;
		  }
		| {
				readonly outcome: "replayed";
				readonly result: AgentConfigurationResultV1;
		  }
		| { readonly outcome: "stale" }
		/** 默认 Key 的当前版本与 expectedKeyVersion 不一致：与配置修订冲突分开表达（#2421）。 */
		| { readonly outcome: "key_stale" }
		| { readonly outcome: "not_authorized" }
		| { readonly outcome: "personal_runtime_shared" }
		| { readonly outcome: "idempotency_conflict" }
	>;
}

export interface AgentConfigurationAuthorizationAdmissionPortV1 {
	authorize(input: {
		readonly schemaVersion: 1;
		readonly agentId: string;
		readonly actorId: string;
		readonly requestId: string;
		readonly traceId: string;
		/** True only for an access-only owner handoff update. */
		readonly accessOnly?: boolean;
	}): Promise<
		| {
				readonly schemaVersion: 1;
				readonly status: "admitted";
				readonly agentId: string;
				readonly actorId: string;
				readonly authorizationRevision: string;
				readonly accessAuthority?: AgentConfigurationAccessAuthorityV1;
				readonly authorityContext?: AgentConfigurationAuthorityContextV1;
		  }
		| {
				readonly schemaVersion: 1;
				readonly status: "rejected";
				readonly agentId: string;
				readonly actorId: string;
		  }
	>;
}

export interface AgentConfigurationImageAdmissionPortV1 {
	admitImage(input: {
		readonly schemaVersion: 1;
		readonly agentId: string;
		readonly requestId: string;
		readonly traceId: string;
		readonly requested: AgentConfigurationSourceSelectionV1;
	}): Promise<
		| {
				readonly schemaVersion: 1;
				readonly status: "admitted";
				readonly agentId: string;
				readonly requestId: string;
				readonly source: AgentConfigurationSourceV1;
				/** Internal admission binding for manifest raw input and canonical JSON. */
				readonly manifestBinding?: {
					readonly requestedSha256: string;
					readonly canonicalSha256: string;
				};
		  }
		| {
				readonly schemaVersion: 1;
				readonly status: "rejected";
				readonly agentId: string;
				readonly requestId: string;
				/**
				 * 多服务档位估算总量超过部署上限，或部署未提供平台身份入口（#3034）；
				 * 其他拒绝不带原因。
				 */
				readonly reason?:
					| "multi_service_resource_cap_exceeded"
					| "platform_identity_entry_unavailable";
		  }
	>;
}

export interface AgentConfigurationModelAdmissionPortV1 {
	admitModels(input: {
		readonly schemaVersion: 1;
		readonly agentId: string;
		readonly requestId: string;
		readonly traceId: string;
		/** Server-resolved source; never supplied by the applicant. */
		readonly source?: AgentConfigurationSourceV1;
		readonly requested: AgentConfigurationModelInputV1;
		readonly current: AgentConfigurationModelV1 | null;
	}): Promise<
		| {
				readonly schemaVersion: 1;
				readonly status: "admitted";
				readonly agentId: string;
				readonly requestId: string;
				readonly configuration: AgentConfigurationModelV1;
		  }
		| {
				readonly schemaVersion: 1;
				readonly status: "rejected";
				readonly agentId: string;
				readonly requestId: string;
				readonly reason?: "codex_model_profile_unsupported";
		  }
	>;
}

export interface AgentConfigurationModelAdmissionRejectionV2 {
	readonly status: "rejected";
	readonly reason: "codex_model_profile_unsupported";
}

export interface AgentConfigurationModelAdmissionPortV2 {
	admitModels(input: {
		readonly agentId: string;
		readonly requestId: string;
		readonly traceId: string;
		/** Server-resolved source; never supplied by the applicant. */
		readonly source?: AgentConfigurationSourceV1;
		readonly requested: AgentConfigurationModelInputV2;
	}): Promise<
		| AgentConfigurationModelV2
		| AgentConfigurationModelAdmissionRejectionV2
		| null
	>;
}

export interface AgentConfigurationSecretAdmissionPortV1 {
	admitSecrets(input: {
		readonly schemaVersion: 1;
		readonly agentId: string;
		readonly requestId: string;
		readonly traceId: string;
		readonly requested: readonly AgentConfigurationSecretReplacementInputV1[];
		readonly current: AgentConfigurationRecordV2["secrets"];
	}): Promise<
		| {
				readonly schemaVersion: 1;
				readonly status: "admitted";
				readonly agentId: string;
				readonly requestId: string;
				readonly secrets: AgentConfigurationRecordV2["secrets"];
		  }
		| {
				readonly schemaVersion: 1;
				readonly status: "rejected";
				readonly agentId: string;
				readonly requestId: string;
		  }
	>;
}

export interface AgentConfigurationChannelAdmissionPortV1 {
	admitChannels(input: {
		readonly schemaVersion: 1;
		readonly agentId: string;
		readonly requestId: string;
		readonly traceId: string;
		readonly requested: readonly AgentConfigurationChannelChangeV1[];
		readonly current: AgentConfigurationRecordV2["channels"];
	}): Promise<
		| {
				readonly schemaVersion: 1;
				readonly status: "admitted";
				readonly agentId: string;
				readonly requestId: string;
				readonly channelRevision: string;
				readonly channels: AgentConfigurationRecordV2["channels"];
		  }
		| {
				readonly schemaVersion: 1;
				readonly status: "rejected";
				readonly agentId: string;
				readonly requestId: string;
		  }
	>;
}

export interface AgentConfigurationUseCaseV1 {
	releaseStandardTemplate(
		command: ReleaseStandardTemplateCommandV1,
		actorContext: AgentConfigurationActorContextV1,
	): Promise<AgentConfigurationResultV1>;
	update(
		command:
			| UpdateAgentConfigurationCommandV2
			| UpdateAgentConfigurationCommandV3
			| UpdateAgentConfigurationCommandV4,
		actorContext: AgentConfigurationActorContextV1,
		attachment?: PendingSecretRecordAttachmentResolverV1,
	): Promise<AgentConfigurationResultV1>;
	replayLegacyV1(
		command: unknown,
		actorContext: AgentConfigurationActorContextV1,
	): Promise<AgentConfigurationResultV1>;

	upgradeCustomImage(
		command: UpgradeCustomAgentImageCommandV1,
		actorContext: AgentConfigurationActorContextV1,
	): Promise<AgentConfigurationResultV1>;
	upgradeCustomManifest(
		command: UpgradeCustomAgentManifestCommandV1,
		actorContext: AgentConfigurationActorContextV1,
	): Promise<AgentConfigurationResultV1>;
}

export type AgentConfigurationErrorCode =
	| "invalid_command"
	| "not_authorized"
	| "not_admitted"
	| "model_profile_unsupported"
	| "resource_cap_exceeded"
	| "platform_identity_entry_unavailable"
	| "no_change"
	| "stale_revision"
	| "key_version_conflict"
	| "idempotency_conflict"
	| "dependency_unavailable"
	| "persistence_failed";

export class AgentConfigurationError extends Error {
	readonly code: AgentConfigurationErrorCode;

	constructor(code: AgentConfigurationErrorCode) {
		super(`Agent configuration ${code.replaceAll("_", " ")}`);
		this.name = "AgentConfigurationError";
		this.code = code;
	}
}

/**
 * Access confirmation for application entries being added to an availability
 * scope (Spec §9.2.2). Returns only the IDs that are registered and active.
 */
export interface AgentConfigurationApplicationAdmissionPortV1 {
	confirmActiveApplications(input: {
		readonly agentId: string;
		readonly applicationIds: readonly string[];
	}): Promise<readonly string[]>;
}

export interface AgentConfigurationUseCaseDependenciesV1 {
	readonly defaultRelayKey?: Pick<
		AgentDefaultRelayKeyDependenciesV1,
		"confirmUsage" | "candidates" | "encrypt" | "currentIdentity" | "verify"
	> & { readonly current?: (agentId: string) => Promise<number | null> };
	readonly standardTemplateReleaseAuthorization?: StandardTemplateReleaseAuthorizationPortV1;
	readonly automaticTemplatePublicationAuthorization?: AutomaticTemplatePublicationAuthorizationPortV1;
	readonly transaction: AgentConfigurationTransactionPortV1;
	readonly authorizationAdmission: AgentConfigurationAuthorizationAdmissionPortV1;
	readonly imageAdmission: AgentConfigurationImageAdmissionPortV1;
	readonly modelAdmission: AgentConfigurationModelAdmissionPortV1;
	readonly keylessModelAdmission?: AgentConfigurationModelAdmissionPortV2;
	readonly secretAdmission: AgentConfigurationSecretAdmissionPortV1;
	readonly channelAdmission: AgentConfigurationChannelAdmissionPortV1;
	/** Without it a new application entry cannot be confirmed and is rejected. */
	readonly applicationAdmission?: AgentConfigurationApplicationAdmissionPortV1;
}

export type InitialAgentConfigurationAdmissionDependenciesV1 = Omit<
	AgentConfigurationUseCaseDependenciesV1,
	"transaction"
>;

export interface AgentConfigurationUseCaseOptionsV1 {
	readonly now?: () => Date;
}
