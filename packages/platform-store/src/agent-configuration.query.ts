import { BrowserCapabilityProjectionV1Schema } from "@agent-infra/contracts/runtime";
import { validateAgentWorkloadDesiredV1 } from "@agent-infra/contracts/workload";
import {
	templateValidationContextV1Schema,
	validateStandardTemplateModelBindingsV1,
} from "@agent-infra/model-catalog";
import {
	type AgentChannelConnectionFactV1,
	type AgentConfigurationAccessTargetV1,
	type AgentConfigurationRecord,
	type AgentConfigurationRecordV2,
	type AgentManagementStateV1,
	type AgentRuntimePresentationDecisionV1,
	type AgentRuntimePresentationExpectationV1,
	type AgentRuntimePresentationFactsV1,
	decideAgentRuntimePresentationV1,
	isAgentApiPrincipalAvailableV1,
	isAgentMaintenanceCreatorV1,
	isAgentOwnerV1,
	isAgentRuntimePresentationVisibleV1,
	isPersonalApiAgentMetadataReadAllowedV1,
	parseStandardTemplateReleaseTargetV1,
	type StandardTemplateReleaseTargetV1,
	type StandardTemplateUpgradeRuntimeFactsV1,
	snapshotAgentRuntimePresentationExpectationV1,
} from "@agent-infra/platform-core";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { default as postgres } from "postgres";
import {
	agentAvailabilityTargetKey,
	decodeAgentAvailabilityTarget,
} from "./agent-availability-target.js";
import {
	AgentConfigurationStoreError,
	canonicalSourceReference,
	maxAccessTargets,
	type PostgresAgentConfigurationOptionsV1,
	validateText,
} from "./agent-configuration.shared.js";
import { decodeVersionedAgentConfigurationRecord } from "./agent-configuration-record.js";
import {
	managedAgentStatusCondition,
	managedRegistrationPending,
	readAgentManagementState,
} from "./agent-management.js";
import { withPlatformPoolDefaults } from "./observed-postgres.js";
import {
	agentApplications,
	agentAvailability,
	agentConfigurationRevisions,
	agentMaintenanceSshGrants,
	agentOwners,
	agentPrincipalGrants,
	agents,
	connectionConsumerDisables,
	connectionConsumerRegistrations,
	connectionManualAssociations,
	sessionSandboxAllocations,
	templatePublicationCatalog,
	wecomConnections,
	wecomSetupSessions,
	workloadReconciliations,
} from "./schema.js";
import type { SingleAgentReleaseRegistrationV1 } from "./template-publications.js";
import {
	decodePersistedWorkloadStateV1,
	supportsMaintenanceConsumerV1,
} from "./workload-reconciliation.js";

type ReadTransaction = Parameters<
	Parameters<ReturnType<typeof drizzle>["transaction"]>[0]
>[0];

export type AgentConfigurationQueryIntentV1 =
	| "discover"
	| "manage"
	| "api_metadata";

export interface AgentConfigurationQueryInputV1 {
	readonly agentId: string;
	readonly actorId: string;
	readonly organizationIds: readonly string[];
	readonly isAdministrator: boolean;
	readonly intent: AgentConfigurationQueryIntentV1;
}

export interface AgentConfigurationProjectionV1 {
	readonly agentId: string;
	readonly revision: number;
	readonly source:
		| {
				readonly kind: "standard";
				readonly templateId: string;
				readonly connectionEnabled: boolean;
		  }
		| {
				readonly kind: "custom";
				readonly interactionMode: "self-managed" | "platform-adapter";
				readonly identityResponsibility?: "self-managed" | "platform-managed";
				/** Persisted multi-service source material, projected without an image reference. */
				readonly manifest?: string;
				readonly workspaceSnapshots?: readonly {
					snapshotId: string;
					name: string;
				}[];
				readonly connectionEnabled: boolean;
		  };
	readonly ownerIds: readonly string[];
	readonly availability: readonly AgentConfigurationAccessTargetV1[];
	readonly modelOptions: readonly {
		readonly optionId: string;
		readonly endpointId: string;
		readonly modelId: string;
		readonly reasoningLevels: readonly string[];
	}[];
	readonly defaultModelOptionId: string | null;
	readonly defaultReasoningLevel: string | null;
	readonly environment: AgentConfigurationRecord["environment"];
	readonly channelKinds: readonly ("wecom_bot" | "wecom_app")[];
	readonly secrets: readonly {
		readonly name: string;
		readonly isSet: true;
		readonly version: number;
	}[];
}

export type AgentConfigurationQueryResultV1 =
	| {
			readonly outcome: "found";
			readonly configuration: AgentConfigurationProjectionV1;
	  }
	| { readonly outcome: "unavailable" };

export type AgentConfigurationAuthorityQueryInputV1 = Omit<
	AgentConfigurationQueryInputV1,
	"intent"
> & {
	/** Narrow marker used only by access-only administrator Owner rescue. */
	readonly allowAdministratorRescue?: boolean;
};

export type AgentConfigurationAuthorityQueryResultV1<
	Configuration extends AgentConfigurationRecord = AgentConfigurationRecordV2,
> =
	| {
			readonly outcome: "found";
			readonly configuration: Configuration;
			readonly management: AgentManagementStateV1;
			readonly authorizationRevision: string;
	  }
	| { readonly outcome: "unavailable" };

export interface AgentRuntimePresentationQueryInputV1 {
	readonly agentId: string;
	readonly actorId: string;
	readonly organizationIds: readonly string[];
	readonly isAdministrator: boolean;
	/** Personal API metadata uses explicit grants, independently of browser discovery. */
	readonly intent?: "discover" | "api_metadata";
	/** Resolved by the authenticated Platform identity adapter; never inferred from ownership. */
	readonly accountStatus: "active" | "disabled" | "revoked";
	/** Management list and detail include pending Runtime registration in availability. */
	readonly managementView?: "presentation";
	readonly expected: AgentRuntimePresentationExpectationV1;
}

export type AgentRuntimePresentationQueryResultV1 =
	AgentRuntimePresentationDecisionV1;

export class PostgresAgentConfigurationQueryV1 {
	readonly #client;
	readonly #database;

	constructor(options: PostgresAgentConfigurationOptionsV1) {
		this.#client = postgres(
			options.databaseUrl,
			withPlatformPoolDefaults({ max: 10 }),
		);
		this.#database = drizzle(this.#client);
	}

	async #maintenanceBinding(input: {
		readonly agentId?: string;
		readonly directoryId?: string;
		readonly actorId?: string;
	}) {
		const rows = await this.#database
			.select({
				directoryId: agents.maintenanceDirectoryId,
				agentId: agents.id,
				creationChannel: agentApplications.creationChannel,
				applicantId: agentApplications.applicantId,
				creatorPrincipalType: agentApplications.creatorPrincipalType,
				creatorPrincipalId: agentApplications.creatorPrincipalId,
				ownerId: agentOwners.ownerId,
			})
			.from(agentApplications)
			.innerJoin(agents, eq(agents.id, agentApplications.agentId))
			.innerJoin(
				agentOwners,
				eq(agentOwners.agentId, agentApplications.agentId),
			)
			.where(
				and(
					input.agentId !== undefined
						? eq(agentApplications.agentId, input.agentId)
						: undefined,
					input.directoryId !== undefined
						? eq(agents.maintenanceDirectoryId, input.directoryId)
						: undefined,
					input.actorId !== undefined
						? eq(agentOwners.ownerId, input.actorId)
						: undefined,
					managedAgentStatusCondition(),
				),
			);
		const creator = rows.find((row) =>
			isAgentMaintenanceCreatorV1(row, row.ownerId),
		);
		return creator
			? {
					directoryId: creator.directoryId,
					agentId: creator.agentId,
					actorId: creator.ownerId,
				}
			: null;
	}

	async readMaintenanceDirectory(scope: { agentId: string; actorId: string }) {
		return (await this.#maintenanceBinding(scope))?.directoryId ?? null;
	}

	async readMaintenanceWorkerBinding(directoryId: string) {
		return this.#maintenanceBinding({ directoryId });
	}

	async supportsMaintenanceConsumer(agentId: string, image: string) {
		const [row] = await this.#database
			.select({ state: workloadReconciliations.state })
			.from(workloadReconciliations)
			.where(eq(workloadReconciliations.agentId, agentId));
		return supportsMaintenanceConsumerV1(row?.state, agentId, image);
	}

	async readMaintenanceTerminalAccess(input: {
		agentId: string;
		actorId: string;
	}) {
		return (await this.readMaintenanceDirectory(input)) !== null;
	}

	async activateMaintenanceDirectory(scope: {
		agentId: string;
		actorId: string;
	}) {
		const directory = await this.readMaintenanceDirectory(scope);
		if (!directory) return null;
		await this.#database
			.update(agents)
			.set({ maintenanceActivatedAt: sql`now()` })
			.where(
				and(
					eq(agents.id, scope.agentId),
					isNull(agents.maintenanceActivatedAt),
				),
			);
		return directory;
	}

	async readSessionMaintenanceBinding(scope: {
		agentId: string;
		sessionId: string;
		sandboxId: string;
	}) {
		const [row] = await this.#database
			.select({
				directoryId: sessionSandboxAllocations.maintenanceDirectoryId,
				enabled: sessionSandboxAllocations.maintenanceViewEnabled,
				receipt: sessionSandboxAllocations.maintenanceViewReceipt,
			})
			.from(sessionSandboxAllocations)
			.where(
				and(
					eq(sessionSandboxAllocations.agentId, scope.agentId),
					eq(sessionSandboxAllocations.conversationId, scope.sessionId),
					eq(sessionSandboxAllocations.sandboxId, scope.sandboxId),
				),
			);
		return row?.enabled
			? {
					directoryId: row.directoryId,
					receipt: row.receipt,
				}
			: null;
	}

	async recordMaintenanceView(
		scope: { agentId: string; sessionId: string; sandboxId: string },
		directoryId: string,
		receipt: { claimUid: string; digest: string },
	) {
		if (!receipt.claimUid || !/^[0-9a-f]{64}$/.test(receipt.digest))
			throw new Error("Invalid maintenance view receipt");
		await this.#database
			.update(sessionSandboxAllocations)
			.set({ maintenanceViewReceipt: receipt })
			.where(
				and(
					eq(sessionSandboxAllocations.agentId, scope.agentId),
					eq(sessionSandboxAllocations.conversationId, scope.sessionId),
					eq(sessionSandboxAllocations.sandboxId, scope.sandboxId),
					eq(sessionSandboxAllocations.maintenanceDirectoryId, directoryId),
					isNull(sessionSandboxAllocations.maintenanceViewReceipt),
				),
			);
		const bound = await this.readSessionMaintenanceBinding(scope);
		if (
			bound?.receipt?.claimUid !== receipt.claimUid ||
			bound.receipt.digest !== receipt.digest
		)
			throw new Error("Maintenance view binding changed");
	}

	async issueMaintenanceSshGrant(input: {
		agentId: string;
		actorId: string;
		tokenDigest: string;
		expiresAt: Date;
	}) {
		await this.#database
			.insert(agentMaintenanceSshGrants)
			.values(input)
			.onConflictDoUpdate({
				target: agentMaintenanceSshGrants.agentId,
				set: {
					actorId: input.actorId,
					tokenDigest: input.tokenDigest,
					expiresAt: input.expiresAt,
				},
			});
	}

	async redeemMaintenanceSshGrant(tokenDigest: string) {
		const [grant] = await this.#database
			.delete(agentMaintenanceSshGrants)
			.where(
				and(
					eq(agentMaintenanceSshGrants.tokenDigest, tokenDigest),
					sql`${agentMaintenanceSshGrants.expiresAt} > now()`,
				),
			)
			.returning({
				agentId: agentMaintenanceSshGrants.agentId,
				actorId: agentMaintenanceSshGrants.actorId,
			});
		return grant ?? null;
	}

	async #apiMetadataGrants(
		transaction: ReadTransaction,
		agentId: string,
		actorId: string,
	) {
		const grants = await transaction
			.select({ grantType: agentPrincipalGrants.grantType })
			.from(agentPrincipalGrants)
			.where(
				and(
					eq(agentPrincipalGrants.agentId, agentId),
					eq(agentPrincipalGrants.principalType, "user"),
					eq(agentPrincipalGrants.principalId, actorId),
					isNull(agentPrincipalGrants.revokedAt),
				),
			);
		return grants.map(({ grantType }) => grantType);
	}

	/**
	 * 当前修订企微渠道的连接事实（#2910）：只按该 Agent 与当前绑定引用读取，
	 * 其他 Agent、旧绑定引用和托管会话之外机器人的行都不参与；租约失效的行按断开处理。
	 */
	async #channelFacts(
		transaction: ReadTransaction,
		agentId: string,
		channels: AgentConfigurationRecord["channels"],
	): Promise<AgentChannelConnectionFactV1[]> {
		if (channels.length === 0) return [];
		const references = channels.map(({ bindingReference }) => bindingReference);
		const sessions = await transaction
			.select({
				sessionId: wecomSetupSessions.sessionId,
				agentId: wecomSetupSessions.agentId,
				kind: wecomSetupSessions.kind,
				status: wecomSetupSessions.status,
				botId: wecomSetupSessions.botId,
				callbackVerified: sql<boolean>`${wecomSetupSessions.callbackVerifiedAt} is not null`,
			})
			.from(wecomSetupSessions)
			.where(
				and(
					eq(wecomSetupSessions.agentId, agentId),
					inArray(wecomSetupSessions.sessionId, references),
				),
			);
		const connections = await transaction
			.select({
				botId: wecomConnections.botId,
				bindingReference: wecomConnections.bindingReference,
				status: sql<string>`case when ${wecomConnections.status} = 'auth_failed' then 'auth_failed' when ${wecomConnections.leaseUntil} > clock_timestamp() then ${wecomConnections.status} else 'disconnected' end`,
			})
			.from(wecomConnections)
			.where(
				and(
					eq(wecomConnections.agentId, agentId),
					inArray(wecomConnections.bindingReference, references),
				),
			);
		return channels.map((channel) => {
			const session = sessions.find(
				(row) => row.sessionId === channel.bindingReference,
			);
			return {
				kind: channel.kind,
				bindingReference: channel.bindingReference,
				session: session
					? {
							agentId: session.agentId,
							kind: session.kind,
							status: session.status,
							callbackVerified: session.callbackVerified === true,
						}
					: null,
				connections: connections
					.filter(
						(row) =>
							row.bindingReference === channel.bindingReference &&
							(!session || row.botId === session.botId),
					)
					.map(({ status }) =>
						// 约束之外的取值不能证明连接，按断开处理。
						status === "verifying" ||
						status === "connected" ||
						status === "auth_failed"
							? status
							: "disconnected",
					),
			};
		});
	}

	/** Recover only an issued revision that still supplies the Agent's current source in this installation's catalog epoch. */
	async readCommittedTemplateReleases(scope: {
		agentId?: string;
		namespace?: string;
	}) {
		const rows = await this
			.#client`select distinct on (a.id) p.binding, t.target->'source' as source, t.target->'workerReceipt' as receipt
			from platform.template_publication_targets t join platform.template_publications p on p.id=t.publication_id
			join platform.agents a on a.id=t.agent_id
			join platform.agent_configuration_revisions c on c.agent_id=a.id and c.revision=a.current_configuration_revision
			left join platform.template_publication_catalog catalog on catalog.template_id=p.template_id
			where p.binding->>'scope'='single-agent' and t.status='applied' and t.target->'workerReceipt'->>'ready'='true'
			and p.binding->'target'->>'agentId'=a.id and t.configuration_revision<=c.revision and c.configuration->'source'=t.target->'source'
			and p.binding->'candidate'->'catalogPublication'=case when catalog.publication_id is null then 'null'::jsonb
				else jsonb_build_object('publicationId',catalog.publication_id,'revision',catalog.revision) end
			and (${scope.agentId ?? null}::text is null or a.id=${scope.agentId ?? null}::text)
			and (${scope.namespace ?? null}::text is null or p.binding->'candidate'->'validationContext'->>'namespace'=${scope.namespace ?? null}::text)
			order by a.id,t.configuration_revision desc`;
		return rows.map(({ binding, source, receipt }) => {
			const [catalogBinding] = validateStandardTemplateModelBindingsV1([
				receipt.catalogBinding,
			]);
			const [workerCatalogBinding] = validateStandardTemplateModelBindingsV1([
				receipt.workerCatalogBinding,
			]);
			if (!catalogBinding || !workerCatalogBinding)
				throw new AgentConfigurationStoreError();
			return {
				target: parseStandardTemplateReleaseTargetV1(binding.target),
				source,
				catalogBinding,
				workerCatalogBinding,
				catalogValidation: receipt.catalogValidation as unknown,
				validationContext: templateValidationContextV1Schema.parse(
					binding.candidate.validationContext,
				),
				configurationRevision: String(binding.candidate.configurationRevision),
				modelId: String(binding.candidate.modelId),
				validation: receipt.validation as unknown,
				catalogReadinessRevision: String(
					binding.candidate.catalogReadinessRevision,
				),
				adoptedReadinessRevision: String(
					binding.candidate.adoptedReadinessRevision,
				),
			};
		});
	}

	/** This pool reads publication state and never waits for a publication advisory lock. */
	async isAgentReleaseRegistered(
		registration: SingleAgentReleaseRegistrationV1,
	) {
		const rows =
			await this.#database.execute(sql`select id from platform.template_publications where id=${registration.target.releaseId}
			and approved_by=${registration.operatorId} and binding=${JSON.stringify(registration)}::text::jsonb and status='prepared'`);
		return rows.length === 1;
	}

	/** A release ID already reserved for one Agent cannot be repurposed by the legacy catalog-only adapter. */
	async hasSingleAgentReleaseRegistration(releaseId: string) {
		const rows = await this.#database.execute(
			sql`select id from platform.template_publications where id=${releaseId} and binding->>'scope'='single-agent'`,
		);
		return rows.length !== 0;
	}

	/** The database catalog position observed when a deployment registers a single-Agent release. */
	async readTemplateCatalogPosition(templateId: string) {
		const [position] = await this.#database
			.select({
				publicationId: templatePublicationCatalog.publicationId,
				revision: templatePublicationCatalog.revision,
			})
			.from(templatePublicationCatalog)
			.where(eq(templatePublicationCatalog.templateId, templateId))
			.limit(1);
		return position ?? null;
	}

	/** Bounded facts for the separate deployment release policy; grants no Owner authority. */
	async readStandardTemplateReleaseAuthority(input: {
		readonly agentId: string;
		readonly templateId: string;
		readonly expiresAtMs?: number;
	}): Promise<
		| {
				readonly outcome: "found";
				readonly authorizationRevision: string;
				readonly configurationRevision: number;
				readonly runtimeRevision: number;
				readonly source: Extract<
					AgentConfigurationRecord["source"],
					{ kind: "standard" }
				>;
		  }
		| { readonly outcome: "unavailable" }
	> {
		try {
			if (!validateText(input.agentId) || !validateText(input.templateId))
				throw new AgentConfigurationStoreError();
			const [current] = await this.#database
				.select({
					configuration: agentConfigurationRevisions.configuration,
					revision: agents.currentConfigurationRevision,
					runtimeRevision: agentConfigurationRevisions.runtimeRevision,
					sourceReference: agentConfigurationRevisions.sourceReference,
					authorizationRevision: agents.authorizationRevision,
				})
				.from(agents)
				.innerJoin(
					agentConfigurationRevisions,
					and(
						eq(agentConfigurationRevisions.agentId, agents.id),
						eq(
							agentConfigurationRevisions.revision,
							agents.currentConfigurationRevision,
						),
					),
				)
				.where(
					and(
						eq(agents.id, input.agentId),
						input.expiresAtMs === undefined
							? undefined
							: sql`clock_timestamp() < ${new Date(input.expiresAtMs).toISOString()}::timestamptz`,
					),
				)
				.limit(1);
			if (!current?.configuration) return { outcome: "unavailable" };
			const configuration = decodeVersionedAgentConfigurationRecord(
				current.configuration,
			);
			if (
				configuration.agentId !== input.agentId ||
				configuration.revision !== current.revision ||
				canonicalSourceReference(configuration) !== current.sourceReference ||
				!validateText(current.authorizationRevision)
			)
				throw new AgentConfigurationStoreError();
			if (
				configuration.source.kind !== "standard" ||
				configuration.source.templateId !== input.templateId
			)
				return { outcome: "unavailable" };
			return {
				outcome: "found",
				authorizationRevision: current.authorizationRevision,
				configurationRevision: current.revision,
				runtimeRevision: current.runtimeRevision,
				source: configuration.source,
			};
		} catch {
			throw new AgentConfigurationStoreError();
		}
	}

	/** Enumerates the current standard-template facts for a deployment fan-out.
	 * The returned targets bind each Agent's current revision and old digest;
	 * the caller must still perform the per-Agent CAS through Core/Transaction.
	 */
	async listStandardTemplateReleaseTargets(input: {
		readonly releaseId: string;
		readonly templateId: string;
		readonly expectedImageDigest: string;
		readonly targetImageDigest: string;
	}): Promise<readonly StandardTemplateReleaseTargetV1[]> {
		try {
			if (
				!validateText(input.releaseId) ||
				!validateText(input.templateId) ||
				!/^sha256:[a-f0-9]{64}$/.test(input.expectedImageDigest) ||
				!/^sha256:[a-f0-9]{64}$/.test(input.targetImageDigest) ||
				input.expectedImageDigest === input.targetImageDigest
			)
				throw new AgentConfigurationStoreError();
			const rows = await this.#database
				.select({
					agentId: agents.id,
					revision: agents.currentConfigurationRevision,
					configuration: agentConfigurationRevisions.configuration,
					sourceReference: agentConfigurationRevisions.sourceReference,
				})
				.from(agents)
				.innerJoin(
					agentConfigurationRevisions,
					and(
						eq(agentConfigurationRevisions.agentId, agents.id),
						eq(
							agentConfigurationRevisions.revision,
							agents.currentConfigurationRevision,
						),
					),
				)
				.orderBy(agents.id);
			const targets = [];
			for (const row of rows) {
				if (!row.configuration) continue;
				const configuration = decodeVersionedAgentConfigurationRecord(
					row.configuration,
				);
				if (
					configuration.agentId !== row.agentId ||
					configuration.revision !== row.revision ||
					canonicalSourceReference(configuration) !== row.sourceReference ||
					configuration.source.kind !== "standard" ||
					configuration.source.templateId !== input.templateId ||
					configuration.source.imageDigest !== input.expectedImageDigest
				)
					continue;
				targets.push({
					schemaVersion: 1 as const,
					releaseId: input.releaseId,
					agentId: row.agentId,
					templateId: input.templateId,
					expectedConfigurationRevision: row.revision,
					expectedImageDigest: input.expectedImageDigest,
					targetImageDigest: input.targetImageDigest,
				});
			}
			return targets;
		} catch (error) {
			if (error instanceof AgentConfigurationStoreError) throw error;
			throw new AgentConfigurationStoreError();
		}
	}

	/** Read the existing verified Runtime projection for compatibility reporting.
	 * This is observational only; it never creates or updates Workload state. */
	async readStandardTemplateUpgradeRuntimeFacts(input: {
		readonly agentId: string;
	}): Promise<StandardTemplateUpgradeRuntimeFactsV1 | null> {
		try {
			if (!validateText(input.agentId))
				throw new AgentConfigurationStoreError();
			const [row] = await this.#database
				.select({
					revision: workloadReconciliations.revision,
					state: workloadReconciliations.state,
				})
				.from(workloadReconciliations)
				.where(eq(workloadReconciliations.agentId, input.agentId))
				.limit(1);
			if (!row) return null;
			const persisted = decodePersistedWorkloadStateV1(
				row.state,
				input.agentId,
			);
			if (!persisted || persisted.legacy || !persisted.state.verified)
				return {
					agentId: input.agentId,
					configurationRevision:
						persisted?.state.sourceConfigurationRevision ?? row.revision,
					modelProjection: null,
				};
			const verified = persisted.state.verified;
			return {
				agentId: input.agentId,
				configurationRevision: verified.configuration.revision,
				modelProjection: verified.modelProjection ?? null,
			};
		} catch (error) {
			if (error instanceof AgentConfigurationStoreError) throw error;
			throw new AgentConfigurationStoreError();
		}
	}

	/** 只返回 V2：没有生产调用方，新调用方必须用 readVersionedAuthority，否则带默认 Key 的 V3 Agent 会不可见（#2401、#2422）。 */
	async readAuthority(
		input: AgentConfigurationAuthorityQueryInputV1,
	): Promise<AgentConfigurationAuthorityQueryResultV1> {
		const result = await this.readVersionedAuthority(input);
		if (result.outcome !== "found" || result.configuration.schemaVersion !== 2)
			return { outcome: "unavailable" };
		return { ...result, configuration: result.configuration };
	}
	/** Internal admission material; an administrator role never grants Owner authority. */
	async readVersionedAuthority(
		input: AgentConfigurationAuthorityQueryInputV1,
	): Promise<
		AgentConfigurationAuthorityQueryResultV1<AgentConfigurationRecord>
	> {
		try {
			if (
				!validateText(input.agentId) ||
				!validateText(input.actorId) ||
				typeof input.isAdministrator !== "boolean" ||
				(input.allowAdministratorRescue !== undefined &&
					typeof input.allowAdministratorRescue !== "boolean") ||
				!Array.isArray(input.organizationIds) ||
				input.organizationIds.length > maxAccessTargets ||
				input.organizationIds.some((id) => !validateText(id))
			)
				throw new AgentConfigurationStoreError();
			return await this.#database.transaction(
				async (transaction) => {
					const management = await readAgentManagementState(
						transaction,
						input.agentId,
					);
					if (
						!management ||
						(!isAgentOwnerV1(management, input.actorId) &&
							!(
								input.isAdministrator && input.allowAdministratorRescue === true
							))
					)
						return { outcome: "unavailable" };
					if (
						management.agentId !== input.agentId ||
						management.ownerIds.length === 0 ||
						new Set(management.ownerIds).size !== management.ownerIds.length ||
						management.ownerIds.some((id) => !validateText(id))
					)
						throw new AgentConfigurationStoreError();
					const [current] = await transaction
						.select({
							configuration: agentConfigurationRevisions.configuration,
							revision: agents.currentConfigurationRevision,
							sourceReference: agentConfigurationRevisions.sourceReference,
							authorizationRevision: agents.authorizationRevision,
						})
						.from(agents)
						.innerJoin(
							agentConfigurationRevisions,
							and(
								eq(agentConfigurationRevisions.agentId, agents.id),
								eq(
									agentConfigurationRevisions.revision,
									agents.currentConfigurationRevision,
								),
							),
						)
						.where(eq(agents.id, input.agentId))
						.limit(1);
					if (!current?.configuration) return { outcome: "unavailable" };
					const configuration = decodeVersionedAgentConfigurationRecord(
						current.configuration,
					);
					if (
						configuration.agentId !== input.agentId ||
						configuration.revision !== current.revision ||
						canonicalSourceReference(configuration) !==
							current.sourceReference ||
						!validateText(current.authorizationRevision)
					)
						throw new AgentConfigurationStoreError();
					return {
						outcome: "found",
						configuration,
						management,
						authorizationRevision: current.authorizationRevision,
					};
				},
				{ isolationLevel: "repeatable read", accessMode: "read only" },
			);
		} catch (error) {
			if (error instanceof AgentConfigurationStoreError) throw error;
			throw new AgentConfigurationStoreError();
		}
	}

	/** Read one database snapshot; Core decides whether it matches the upstream projection. */
	async readRuntimePresentation(
		input: AgentRuntimePresentationQueryInputV1,
	): Promise<AgentRuntimePresentationQueryResultV1> {
		try {
			if (
				(input.intent !== undefined &&
					input.intent !== "discover" &&
					input.intent !== "api_metadata") ||
				!validateText(input.agentId) ||
				!validateText(input.actorId) ||
				(input.accountStatus !== "active" &&
					input.accountStatus !== "disabled" &&
					input.accountStatus !== "revoked") ||
				typeof input.isAdministrator !== "boolean" ||
				!Array.isArray(input.organizationIds) ||
				input.organizationIds.length > maxAccessTargets ||
				input.organizationIds.some((id) => !validateText(id))
			)
				throw new AgentConfigurationStoreError();
			const expected = snapshotAgentRuntimePresentationExpectationV1(
				input.expected,
			);
			const apiMetadataRequested = input.intent === "api_metadata";
			const actor = {
				schemaVersion: 1 as const,
				userId: input.actorId,
				accountStatus:
					input.accountStatus === "active"
						? ("active" as const)
						: ("disabled" as const),
				organizationIds: [...input.organizationIds],
				isAdministrator: input.isAdministrator,
			};
			return await this.#database.transaction(
				async (transaction) => {
					const management = await readAgentManagementState(
						transaction,
						input.agentId,
					);
					if (!management) return { outcome: "unavailable" };
					const apiMetadata = apiMetadataRequested
						? {
								agentId: input.agentId,
								userId: actor.userId,
								grantTypes: await this.#apiMetadataGrants(
									transaction,
									input.agentId,
									actor.userId,
								),
							}
						: undefined;
					if (
						!isAgentRuntimePresentationVisibleV1(management, actor, apiMetadata)
					)
						return { outcome: "unavailable" };
					const [current] = await transaction
						.select({
							configuration: agentConfigurationRevisions.configuration,
							revision: agents.currentConfigurationRevision,
							runtimeRevision: agentConfigurationRevisions.runtimeRevision,
							sourceReference: agentConfigurationRevisions.sourceReference,
							...(input.managementView === "presentation"
								? { registrationPending: managedRegistrationPending(agents.id) }
								: {}),
						})
						.from(agents)
						.innerJoin(
							agentConfigurationRevisions,
							and(
								eq(agentConfigurationRevisions.agentId, agents.id),
								eq(
									agentConfigurationRevisions.revision,
									agents.currentConfigurationRevision,
								),
							),
						)
						.where(eq(agents.id, input.agentId))
						.limit(1);
					if (!current?.configuration) return { outcome: "unavailable" };
					const configuration = decodeVersionedAgentConfigurationRecord(
						current.configuration,
					);
					if (
						configuration.agentId !== input.agentId ||
						configuration.revision !== current.revision ||
						canonicalSourceReference(configuration) !== current.sourceReference
					)
						throw new AgentConfigurationStoreError();
					// Runtime capabilities belong to the Runtime revision; channels and
					// the expected snapshot stay on the current configuration (ADR-0028).
					let runtimeConfiguration = configuration;
					if (current.runtimeRevision !== current.revision) {
						const [runtimeRow] = await transaction
							.select({
								configuration: agentConfigurationRevisions.configuration,
								sourceReference: agentConfigurationRevisions.sourceReference,
							})
							.from(agentConfigurationRevisions)
							.where(
								and(
									eq(agentConfigurationRevisions.agentId, input.agentId),
									eq(
										agentConfigurationRevisions.revision,
										current.runtimeRevision,
									),
								),
							)
							.limit(1);
						if (!runtimeRow?.configuration)
							throw new AgentConfigurationStoreError();
						runtimeConfiguration = decodeVersionedAgentConfigurationRecord(
							runtimeRow.configuration,
						);
						if (
							runtimeConfiguration.agentId !== input.agentId ||
							runtimeConfiguration.revision !== current.runtimeRevision ||
							runtimeRow.sourceReference !== current.sourceReference
						)
							throw new AgentConfigurationStoreError();
					}
					const [row] = await transaction
						.select({
							revision: workloadReconciliations.revision,
							state: workloadReconciliations.state,
						})
						.from(workloadReconciliations)
						.where(eq(workloadReconciliations.agentId, input.agentId))
						.limit(1);
					let runtime: AgentRuntimePresentationFactsV1["runtime"] = null;
					if (row) {
						let persisted: ReturnType<typeof decodePersistedWorkloadStateV1> =
							null;
						try {
							persisted = decodePersistedWorkloadStateV1(
								row.state,
								input.agentId,
							);
						} catch {
							/* Invalid persisted runtime data provides no verified facts. */
						}
						if (persisted && !persisted.legacy && persisted.state.verified) {
							const state = persisted.state;
							const verified = persisted.state.verified;
							const [active] = await transaction
								.select({
									configuration: agentConfigurationRevisions.configuration,
									sourceReference: agentConfigurationRevisions.sourceReference,
								})
								.from(agentConfigurationRevisions)
								.where(
									and(
										eq(agentConfigurationRevisions.agentId, input.agentId),
										eq(
											agentConfigurationRevisions.revision,
											verified.configuration.revision,
										),
									),
								)
								.limit(1);
							if (active?.configuration) {
								try {
									const verifiedConfiguration =
										decodeVersionedAgentConfigurationRecord(
											active.configuration,
										);
									if (
										verifiedConfiguration.agentId !== input.agentId ||
										verifiedConfiguration.revision !==
											verified.configuration.revision ||
										canonicalSourceReference(verifiedConfiguration) !==
											active.sourceReference
									)
										throw new AgentConfigurationStoreError();
									const deployment = validateAgentWorkloadDesiredV1(
										verified.deployment,
									);
									runtime = {
										revision: row.revision,
										state,
										verifiedConfiguration,
										verifiedSourceReference: active.sourceReference,
										deployment: {
											agentId: deployment.agentId,
											configRevision: deployment.configRevision,
											workloadRevision: deployment.workloadRevision,
											fence: deployment.fence,
											desiredState: deployment.desiredState,
											imageDigest: deployment.imageDigest,
											runtimeManifest: {
												interactionMode:
													deployment.runtimeManifest.interactionMode,
												...(deployment.runtimeManifest.capabilities?.browser
													? {
															capabilities: {
																browser:
																	deployment.runtimeManifest.capabilities
																		.browser,
															},
														}
													: {}),
											},
											route: {
												exposure: deployment.route.exposure,
												...(deployment.route.exposure === "self-managed" &&
												deployment.route.interactionOrigin
													? {
															interactionOrigin:
																deployment.route.interactionOrigin.origin,
															...(deployment.route.interactionPath
																? {
																		interactionPath:
																			deployment.route.interactionPath,
																	}
																: {}),
														}
													: {}),
											},
										},
									};
								} catch {
									/* Incomplete history or invalid deployment is not runtime evidence. */
								}
							}
						}
					}
					if (
						current.registrationPending &&
						runtime?.deployment.runtimeManifest.capabilities?.browser &&
						!BrowserCapabilityProjectionV1Schema.safeParse(
							runtime.state.capabilities?.browser,
						).success
					)
						return { outcome: "unavailable" };
					// 自动登记与 Consumer 停用状态与可见性检查同一快照（PRD §9.1、Spec §13.5.7），只取状态。
					// Owner 手工关联只在核实通过后写入，因此等同已登记（registered → associated）。
					const [manualAssociation] = await transaction
						.select({ agentId: connectionManualAssociations.agentId })
						.from(connectionManualAssociations)
						.where(eq(connectionManualAssociations.agentId, input.agentId))
						.limit(1);
					const [automaticRegistration] = await transaction
						.select({ status: connectionConsumerRegistrations.status })
						.from(connectionConsumerRegistrations)
						.where(eq(connectionConsumerRegistrations.agentId, input.agentId))
						.limit(1);
					const registration =
						automaticRegistration ??
						(manualAssociation ? { status: "registered" as const } : undefined);
					const [consumerDisable] = automaticRegistration
						? await transaction
								.select({ status: connectionConsumerDisables.status })
								.from(connectionConsumerDisables)
								.where(eq(connectionConsumerDisables.agentId, input.agentId))
								.limit(1)
						: [];
					return decideAgentRuntimePresentationV1({
						agentId: input.agentId,
						actor,
						...(apiMetadata === undefined ? {} : { apiMetadata }),
						expected,
						facts: {
							management,
							managedRegistrationPending: current.registrationPending,
							configuration,
							runtimeConfiguration,
							sourceReference: current.sourceReference,
							channels: await this.#channelFacts(
								transaction,
								input.agentId,
								configuration.channels,
							),
							connectionConsumerRegistrationStatus:
								registration?.status ?? null,
							connectionConsumerDisableStatus: consumerDisable?.status ?? null,
							runtime,
						},
					});
				},
				{ isolationLevel: "repeatable read", accessMode: "read only" },
			);
		} catch (error) {
			if (error instanceof AgentConfigurationStoreError) throw error;
			throw new AgentConfigurationStoreError();
		}
	}

	async read(
		input: AgentConfigurationQueryInputV1,
	): Promise<AgentConfigurationQueryResultV1> {
		try {
			if (
				!validateText(input.agentId) ||
				!validateText(input.actorId) ||
				typeof input.isAdministrator !== "boolean" ||
				(input.intent !== "discover" &&
					input.intent !== "manage" &&
					input.intent !== "api_metadata") ||
				!Array.isArray(input.organizationIds) ||
				input.organizationIds.length > maxAccessTargets ||
				input.organizationIds.some(
					(organizationId) => !validateText(organizationId),
				)
			) {
				throw new AgentConfigurationStoreError();
			}
			return await this.#database.transaction(
				async (transaction) => {
					const [current] = await transaction
						.select({
							currentConfigurationRevision: agents.currentConfigurationRevision,
							configuration: agentConfigurationRevisions.configuration,
							sourceReference: agentConfigurationRevisions.sourceReference,
						})
						.from(agents)
						.innerJoin(
							agentConfigurationRevisions,
							and(
								eq(agentConfigurationRevisions.agentId, agents.id),
								eq(
									agentConfigurationRevisions.revision,
									agents.currentConfigurationRevision,
								),
							),
						)
						.where(eq(agents.id, input.agentId))
						.limit(1);
					if (!current?.configuration) return { outcome: "unavailable" };
					const [owners, availabilityRows] = await Promise.all([
						transaction
							.select({ ownerId: agentOwners.ownerId })
							.from(agentOwners)
							.where(eq(agentOwners.agentId, input.agentId)),
						transaction
							.select({
								targetType: agentAvailability.targetType,
								targetId: agentAvailability.targetId,
							})
							.from(agentAvailability)
							.where(eq(agentAvailability.agentId, input.agentId)),
					]);
					const ownerIds = owners.map(({ ownerId }) => ownerId).toSorted();
					if (
						ownerIds.length === 0 ||
						new Set(ownerIds).size !== ownerIds.length ||
						ownerIds.some((ownerId) => !validateText(ownerId)) ||
						availabilityRows.some(
							(row) =>
								!decodeAgentAvailabilityTarget(row) ||
								!validateText(row.targetId),
						)
					) {
						throw new AgentConfigurationStoreError();
					}
					const availability: AgentConfigurationAccessTargetV1[] =
						availabilityRows
							.flatMap((row) => decodeAgentAvailabilityTarget(row) ?? [])
							.toSorted((left, right) => {
								const leftKey = agentAvailabilityTargetKey(left);
								const rightKey = agentAvailabilityTargetKey(right);
								return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
							});
					const owner = ownerIds.includes(input.actorId);
					// Application entries never admit a user (Spec §9.2.2).
					const available = availability.some((target) =>
						target.kind === "user"
							? target.userId === input.actorId
							: target.kind === "organization" &&
								input.organizationIds.includes(target.organizationId),
					);
					if (input.intent === "api_metadata") {
						const grants = await this.#apiMetadataGrants(
							transaction,
							input.agentId,
							input.actorId,
						);
						if (
							!isPersonalApiAgentMetadataReadAllowedV1(grants) ||
							!isAgentApiPrincipalAvailableV1(
								{ ownerIds, availability },
								{ kind: "user", id: input.actorId },
								{
									userId: input.actorId,
									organizationIds: input.organizationIds,
									accountStatus: "active",
								},
							)
						) {
							return { outcome: "unavailable" };
						}
					} else if (
						!input.isAdministrator &&
						!owner &&
						(input.intent === "manage" || !available)
					) {
						return { outcome: "unavailable" };
					}

					const configuration = decodeVersionedAgentConfigurationRecord(
						current.configuration,
					);
					if (
						configuration.agentId !== input.agentId ||
						configuration.revision !== current.currentConfigurationRevision ||
						current.sourceReference !== canonicalSourceReference(configuration)
					) {
						throw new AgentConfigurationStoreError();
					}
					const projectedSource =
						configuration.source.kind === "standard"
							? {
									kind: "standard" as const,
									templateId: current.sourceReference,
									connectionEnabled: configuration.source.connectionEnabled,
								}
							: {
									kind: "custom" as const,
									interactionMode: configuration.source.interactionMode,
									...(configuration.source.interactionMode === "self-managed"
										? {
												identityResponsibility:
													configuration.source.identityResponsibility,
											}
										: {}),
									...("manifest" in configuration.source
										? { manifest: configuration.source.manifest }
										: {}),
									...(configuration.source.workspaceSnapshots === undefined
										? {}
										: {
												workspaceSnapshots:
													configuration.source.workspaceSnapshots,
											}),
									connectionEnabled: configuration.source.connectionEnabled,
								};
					return {
						outcome: "found",
						configuration: {
							agentId: configuration.agentId,
							revision: configuration.revision,
							source: projectedSource,
							ownerIds,
							availability,
							modelOptions:
								configuration.modelConfiguration?.options.map((option) => ({
									optionId: option.optionId,
									endpointId: option.endpointId,
									modelId: option.modelId,
									reasoningLevels: option.reasoningLevels,
								})) ?? [],
							defaultModelOptionId:
								configuration.modelConfiguration?.defaultOptionId ?? null,
							defaultReasoningLevel:
								configuration.modelConfiguration?.defaultReasoningLevel ?? null,
							environment: configuration.environment,
							channelKinds: configuration.channels.map(({ kind }) => kind),
							secrets: configuration.secrets.map(({ name, version }) => ({
								name,
								isSet: true as const,
								version,
							})),
						},
					};
				},
				{ isolationLevel: "repeatable read", accessMode: "read only" },
			);
		} catch (error) {
			if (error instanceof AgentConfigurationStoreError) throw error;
			throw new AgentConfigurationStoreError();
		}
	}

	/**
	 * Access confirmation for application entries being added to an availability
	 * scope (Spec §9.2.2): returns only registered, active application IDs and
	 * nothing else about other applications.
	 */
	async confirmActiveApplications(input: {
		readonly agentId: string;
		readonly applicationIds: readonly string[];
	}): Promise<readonly string[]> {
		if (
			!validateText(input.agentId) ||
			!Array.isArray(input.applicationIds) ||
			input.applicationIds.length === 0 ||
			input.applicationIds.length > maxAccessTargets ||
			input.applicationIds.some((id) => !validateText(id))
		)
			throw new AgentConfigurationStoreError();
		try {
			const rows = await this.#client<{ id: string }[]>`
				select id from platform.platform_applications
				where id = any(${[...input.applicationIds]}::text[]) and status = 'active'
			`;
			return rows.map(({ id }) => id);
		} catch {
			throw new AgentConfigurationStoreError();
		}
	}

	async close(): Promise<void> {
		try {
			await this.#client.end();
		} catch {
			throw new AgentConfigurationStoreError();
		}
	}
}
