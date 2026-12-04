import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	AgentConfigurationRelayKeyAttachmentV1,
	AgentConfigurationTransactionPortV1,
	AgentConfigurationWritePlanV1,
	PendingSecretRecordAttachmentsV1,
} from "@agent-infra/platform-core";
import { WorkspaceSnapshotBindingErrorV1 } from "@agent-infra/platform-core";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { default as postgres } from "postgres";
import {
	AgentConfigurationStoreError,
	canonicalSourceReference,
	commandType,
	decodedReplay,
	type PostgresAgentConfigurationOptionsV1,
	StaleAgentConfigurationCommit,
	scopeType,
	validatedPlan,
	validateText,
} from "./agent-configuration.shared.js";
import { decodeVersionedAgentConfigurationRecord } from "./agent-configuration-record.js";
import { isPersonalRuntimeScopeConflict } from "./external-services.js";
import { withPlatformPoolDefaults } from "./observed-postgres.js";
import {
	advanceAgentConfigurationRevision,
	configurationVersionTransitionAllowed,
	insertAgentConfigurationEffects,
	replaceAgentAccess,
	replaceAgentDefaultRelayKeyInTransaction,
	replaceSkillHubAgentBindings,
} from "./plan-writes.js";
import {
	agentApplications,
	agentConfigurationRevisions,
	agentOwners,
	agents,
	auditEvents,
	idempotencyRecords,
	relayKeySubjects,
	wecomConnections,
	wecomSetupSessions,
} from "./schema.js";
import { insertPendingSecretRecordAttachments } from "./secret-records.js";
import {
	assertAutomaticTemplatePublicationCommitV1,
	lockTemplatePublicationV1,
	recordAutomaticTemplatePublicationResultV1,
	recordRegisteredAgentSourceV1,
	TemplateCatalogSourceConflict,
} from "./template-publication-guards.js";

class ReleaseApprovalRejected extends Error {}

export class PostgresAgentConfigurationTransactionV1
	implements AgentConfigurationTransactionPortV1
{
	readonly #client;
	readonly #database;

	constructor(options: PostgresAgentConfigurationOptionsV1) {
		this.#client = postgres(
			options.databaseUrl,
			withPlatformPoolDefaults({ max: 10 }),
		);
		this.#database = drizzle(this.#client);
	}

	async read(
		input: Parameters<AgentConfigurationTransactionPortV1["read"]>[0],
	): ReturnType<AgentConfigurationTransactionPortV1["read"]> {
		try {
			if (
				input.schemaVersion !== 1 ||
				!validateText(input.agentId) ||
				!validateText(input.actorId) ||
				!/^[A-Za-z0-9._~-]{1,128}$/.test(input.idempotencyKey) ||
				!/^[a-f0-9]{64}$/.test(input.requestDigest)
			) {
				throw new AgentConfigurationStoreError();
			}
			return await this.#database.transaction(
				async (transaction) => {
					const [existing] = await transaction
						.select({
							requestDigest: idempotencyRecords.requestDigest,
							status: idempotencyRecords.status,
							result: idempotencyRecords.result,
						})
						.from(idempotencyRecords)
						.where(
							and(
								eq(idempotencyRecords.scopeType, input.scopeType ?? scopeType),
								eq(idempotencyRecords.scopeId, input.agentId),
								eq(idempotencyRecords.actorId, input.actorId),
								eq(
									idempotencyRecords.commandType,
									input.commandType ?? commandType,
								),
								eq(idempotencyRecords.idempotencyKey, input.idempotencyKey),
							),
						)
						.limit(1);
					if (existing)
						return decodedReplay(existing, input.requestDigest, input.agentId);

					const [current] = await transaction
						.select({
							currentConfigurationRevision: agents.currentConfigurationRevision,
							authorizationRevision: agents.authorizationRevision,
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
					if (!current?.configuration) return { outcome: "missing" };
					if (!validateText(current.authorizationRevision)) {
						throw new AgentConfigurationStoreError();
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
					return {
						outcome: "ready",
						record: {
							schemaVersion: 1,
							configuration,
							authorizationRevision: current.authorizationRevision,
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

	async commit(
		input: AgentConfigurationWritePlanV1,
		attachments?: PendingSecretRecordAttachmentsV1,
		defaultRelayKey?: AgentConfigurationRelayKeyAttachmentV1,
		checkManualReleaseBinding?: () => Promise<boolean>,
	): ReturnType<AgentConfigurationTransactionPortV1["commit"]> {
		return this.#commit(
			input,
			attachments,
			undefined,
			defaultRelayKey,
			checkManualReleaseBinding,
		);
	}

	async commitWecomSetup(
		input: AgentConfigurationWritePlanV1,
		claim: {
			readonly sessionId: string;
			readonly holderId: string;
			readonly fence: number;
		},
	): ReturnType<AgentConfigurationTransactionPortV1["commit"]> {
		return this.#commit(input, undefined, { ...claim, kind: "connection" });
	}

	async commitWecomReplacementProbe(
		input: AgentConfigurationWritePlanV1,
		probe: {
			readonly sessionId: string;
			readonly holderId: string;
			readonly fence: number;
		},
	): ReturnType<AgentConfigurationTransactionPortV1["commit"]> {
		return this.#commit(input, undefined, { ...probe, kind: "replacement" });
	}

	async #commit(
		input: AgentConfigurationWritePlanV1,
		attachments?: PendingSecretRecordAttachmentsV1,
		wecom?: {
			readonly kind: "connection" | "replacement";
			readonly sessionId: string;
			readonly holderId: string;
			readonly fence: number;
		},
		defaultRelayKey?: AgentConfigurationRelayKeyAttachmentV1,
		checkManualReleaseBinding?: () => Promise<boolean>,
	): ReturnType<AgentConfigurationTransactionPortV1["commit"]> {
		try {
			const plan = validatedPlan(input);
			if (
				wecom &&
				(!validateText(wecom.sessionId) ||
					!validateText(wecom.holderId) ||
					!Number.isSafeInteger(wecom.fence) ||
					wecom.fence < 1)
			)
				throw new AgentConfigurationStoreError();
			const { configuration, result } = plan;
			const idempotencyScopeType = plan.idempotency.scopeType ?? scopeType;
			const idempotencyCommandType =
				plan.idempotency.commandType ?? commandType;
			return await this.#database.transaction(async (transaction) => {
				let workerDeadline: string | undefined;
				const assertManualReleaseApproval = async () => {
					if (
						checkManualReleaseBinding &&
						(await checkManualReleaseBinding()) !== true
					)
						throw new ReleaseApprovalRejected();
					if (plan.releaseExpiresAtMs === undefined && !workerDeadline) return;
					const deadline =
						plan.releaseExpiresAtMs === undefined
							? null
							: new Date(plan.releaseExpiresAtMs).toISOString();
					const [row] = await transaction.execute(
						sql`select clock_timestamp() < least(${deadline}::timestamptz,${workerDeadline ?? null}::timestamptz) as permitted`,
					);
					if (row?.permitted !== true) throw new ReleaseApprovalRejected();
				};
				await lockTemplatePublicationV1(transaction, configuration.source);
				await assertAutomaticTemplatePublicationCommitV1(transaction, plan);
				const [agent] = await transaction
					.select({
						currentConfigurationRevision: agents.currentConfigurationRevision,
						authorizationRevision: agents.authorizationRevision,
					})
					.from(agents)
					.where(eq(agents.id, plan.agentId))
					.for("update")
					.limit(1);
				if (!agent) return { outcome: "stale" as const };

				const [existing] = await transaction
					.select({
						requestDigest: idempotencyRecords.requestDigest,
						status: idempotencyRecords.status,
						result: idempotencyRecords.result,
					})
					.from(idempotencyRecords)
					.where(
						and(
							eq(idempotencyRecords.scopeType, idempotencyScopeType),
							eq(idempotencyRecords.scopeId, plan.agentId),
							eq(idempotencyRecords.actorId, plan.auditEvent.actorId),
							eq(idempotencyRecords.commandType, idempotencyCommandType),
							eq(idempotencyRecords.idempotencyKey, plan.idempotency.key),
						),
					)
					.limit(1);
				if (existing) {
					await assertManualReleaseApproval();
					return decodedReplay(
						existing,
						plan.idempotency.requestDigest,
						plan.agentId,
					);
				}

				if (
					agent.currentConfigurationRevision !== plan.baseRevision ||
					agent.authorizationRevision !== plan.expectedAuthorizationRevision
				) {
					return { outcome: "stale" as const };
				}
				if (plan.expectedDefaultRelayKeyVersion !== undefined) {
					// Match the Key writer's lock order: Agent first, then its Key subject.
					const [key] = await transaction
						.select({ version: relayKeySubjects.currentVersion })
						.from(relayKeySubjects)
						.where(
							and(
								eq(relayKeySubjects.purpose, "agent-default"),
								eq(relayKeySubjects.subjectId, plan.agentId),
							),
						)
						.for("share");
					if (key?.version !== plan.expectedDefaultRelayKeyVersion)
						return { outcome: "key_stale" as const };
				}
				let setup: { readonly botId: string } | undefined;
				if (wecom) {
					const [candidate] = await transaction
						.select({ botId: wecomSetupSessions.botId })
						.from(wecomSetupSessions)
						.where(eq(wecomSetupSessions.sessionId, wecom.sessionId))
						.limit(1);
					if (!candidate?.botId) return { outcome: "stale" as const };
					await transaction.execute(
						sql`select pg_advisory_xact_lock(hashtextextended(${`wecom-setup:${candidate.botId}`},0))`,
					);
					const foreignBinding = await transaction.execute(sql`
						select 1 from ${wecomConnections} w join ${agents} a on a.id=w.agent_id
						join ${agentConfigurationRevisions} c on c.agent_id=a.id and c.revision=a.current_configuration_revision
						where w.bot_id=${candidate.botId} and w.agent_id<>${plan.agentId}
						and c.configuration->'channels' @> jsonb_build_array(jsonb_build_object('kind','wecom_bot','bindingReference',w.binding_reference))
						and not exists(select 1 from jsonb_array_elements(c.configuration->'channels') channel where channel->>'kind'='wecom_bot' and channel->>'bindingReference'=w.binding_reference and channel->>'enabled'='false')
						for share of a
					`);
					if (foreignBinding.length) return { outcome: "stale" as const };
					if (wecom.kind === "connection") {
						const [connection] = await transaction
							.select({ botId: wecomConnections.botId })
							.from(wecomConnections)
							.where(
								and(
									eq(wecomConnections.botId, candidate.botId),
									eq(wecomConnections.agentId, plan.agentId),
									eq(wecomConnections.bindingReference, wecom.sessionId),
									eq(wecomConnections.holderId, wecom.holderId),
									eq(wecomConnections.fence, wecom.fence),
									sql`${wecomConnections.leaseUntil} > clock_timestamp()`,
									sql`${wecomConnections.status} in ('verifying','connected')`,
								),
							)
							.for("update")
							.limit(1);
						if (!connection) return { outcome: "stale" as const };
					}
					const [session] = await transaction
						.select({
							botId: wecomSetupSessions.botId,
							kind: wecomSetupSessions.kind,
							callbackVerifiedAt: wecomSetupSessions.callbackVerifiedAt,
						})
						.from(wecomSetupSessions)
						.where(
							and(
								eq(wecomSetupSessions.sessionId, wecom.sessionId),
								eq(wecomSetupSessions.agentId, plan.agentId),
								eq(wecomSetupSessions.actorId, plan.auditEvent.actorId),
								eq(wecomSetupSessions.configurationRevision, plan.baseRevision),
								eq(
									wecomSetupSessions.authorizationRevision,
									plan.expectedAuthorizationRevision,
								),
								eq(wecomSetupSessions.status, "verifying"),
								sql`${wecomSetupSessions.expiresAt} > clock_timestamp()`,
								...(wecom.kind === "replacement"
									? [
											eq(wecomSetupSessions.probeHolderId, wecom.holderId),
											eq(wecomSetupSessions.probeFence, wecom.fence),
											sql`${wecomSetupSessions.probeLeaseUntil} > clock_timestamp()`,
											sql`${wecomSetupSessions.botVerifiedAt} > clock_timestamp() - interval '30 seconds'`,
										]
									: []),
							),
						)
						.for("update")
						.limit(1);
					if (
						!session ||
						session.botId !== candidate.botId ||
						(wecom.kind === "replacement" && session.kind !== "wecom_bot") ||
						(session.kind === "wecom_app" && !session.callbackVerifiedAt) ||
						configuration.channelRevision !== wecom.sessionId ||
						!configuration.channels.some(
							(channel) =>
								channel.kind === session.kind &&
								channel.bindingReference === wecom.sessionId,
						)
					)
						return { outcome: "stale" as const };
					const [owner] = await transaction
						.select({ ownerId: agentOwners.ownerId })
						.from(agentOwners)
						.where(
							and(
								eq(agentOwners.agentId, plan.agentId),
								eq(agentOwners.ownerId, plan.auditEvent.actorId),
							),
						)
						.for("share")
						.limit(1);
					if (!owner) return { outcome: "stale" as const };
					setup = { botId: candidate.botId };
				}
				let applicationId: string | undefined;
				if (plan.expectedManagementRevision !== null) {
					const [application] = await transaction
						.select({
							id: agentApplications.id,
							managementRevision: agentApplications.managementRevision,
						})
						.from(agentApplications)
						.where(eq(agentApplications.agentId, plan.agentId))
						.for("update")
						.limit(1);
					if (
						!application ||
						application.managementRevision !==
							plan.expectedManagementRevision ||
						plan.accessUpdate?.expectedRevision === Number.MAX_SAFE_INTEGER
					) {
						return { outcome: "stale" as const };
					}
					applicationId = application.id;
				}
				const [previous] = await transaction
					.select({ configuration: agentConfigurationRevisions.configuration })
					.from(agentConfigurationRevisions)
					.where(
						and(
							eq(agentConfigurationRevisions.agentId, plan.agentId),
							eq(agentConfigurationRevisions.revision, plan.baseRevision),
						),
					)
					.limit(1);
				if (!previous?.configuration) throw new AgentConfigurationStoreError();
				const previousConfiguration = decodeVersionedAgentConfigurationRecord(
					previous.configuration,
				);
				if (wecom?.kind === "replacement" && setup) {
					const [old] = await transaction
						.select({ sessionId: wecomSetupSessions.sessionId })
						.from(wecomSetupSessions)
						.where(
							and(
								eq(wecomSetupSessions.agentId, plan.agentId),
								eq(wecomSetupSessions.botId, setup.botId),
								eq(wecomSetupSessions.kind, "wecom_bot"),
								eq(wecomSetupSessions.status, "active"),
								sql`${wecomSetupSessions.sessionId} != ${wecom.sessionId}`,
							),
						)
						.limit(1);
					if (
						!old ||
						!previousConfiguration.channels.some(
							(channel) =>
								channel.kind === "wecom_bot" &&
								channel.bindingReference === old.sessionId,
						)
					)
						return { outcome: "stale" as const };
				}
				if (
					previousConfiguration.agentId !== plan.agentId ||
					previousConfiguration.revision !== plan.baseRevision ||
					(plan.nextRevision === plan.baseRevision &&
						!isDeepStrictEqual(configuration, previousConfiguration))
				) {
					throw new AgentConfigurationStoreError();
				}
				if (
					!configurationVersionTransitionAllowed(
						plan,
						configuration,
						previousConfiguration,
						defaultRelayKey !== undefined,
					)
				)
					throw new AgentConfigurationStoreError();

				// 默认 Key 与配置修订、模型集合在同一事务内前进；Key 版本冲突在任何配置写入之前
				// 返回，与配置修订冲突（stale）区分开。
				if (
					defaultRelayKey &&
					(await replaceAgentDefaultRelayKeyInTransaction(
						transaction,
						plan,
						defaultRelayKey,
					)) === "stale"
				)
					return { outcome: "key_stale" as const };

				if (plan.manualRelease) {
					if (!checkManualReleaseBinding) throw new ReleaseApprovalRejected();
					workerDeadline = await recordRegisteredAgentSourceV1(
						transaction,
						plan,
						previousConfiguration,
						assertManualReleaseApproval,
					);
				}
				if (
					!(await advanceAgentConfigurationRevision(
						transaction,
						plan,
						configuration,
					))
				) {
					throw new StaleAgentConfigurationCommit();
				}
				await insertPendingSecretRecordAttachments(
					transaction,
					attachments,
					configuration,
					previousConfiguration,
				);
				await replaceSkillHubAgentBindings(transaction, plan);

				if (plan.accessUpdate && applicationId) {
					const accessAdvanced = await transaction
						.update(agentApplications)
						.set({ managementRevision: plan.accessUpdate.expectedRevision + 1 })
						.where(
							and(
								eq(agentApplications.id, applicationId),
								eq(
									agentApplications.managementRevision,
									plan.accessUpdate.expectedRevision,
								),
							),
						)
						.returning({ id: agentApplications.id });
					if (accessAdvanced.length !== 1) {
						throw new StaleAgentConfigurationCommit();
					}
					await replaceAgentAccess(
						transaction,
						plan.accessUpdate,
						plan.auditEvent.occurredAt,
					);
				}

				await transaction.insert(idempotencyRecords).values({
					id: randomUUID(),
					scopeType: idempotencyScopeType,
					scopeId: plan.agentId,
					actorId: plan.auditEvent.actorId,
					commandType: idempotencyCommandType,
					idempotencyKey: plan.idempotency.key,
					requestDigest: plan.idempotency.requestDigest,
					status: "completed",
					result: { ...result },
					createdAt: plan.auditEvent.occurredAt,
					updatedAt: plan.auditEvent.occurredAt,
				});
				await insertAgentConfigurationEffects(transaction, plan);
				await assertAutomaticTemplatePublicationCommitV1(transaction, plan);
				await recordAutomaticTemplatePublicationResultV1(transaction, plan);
				if (wecom && setup) {
					const activated = await transaction
						.update(wecomSetupSessions)
						.set({ status: "active" })
						.where(
							and(
								eq(wecomSetupSessions.sessionId, wecom.sessionId),
								eq(wecomSetupSessions.status, "verifying"),
								sql`${wecomSetupSessions.expiresAt} > clock_timestamp()`,
								wecom.kind === "connection"
									? sql`exists (select 1 from ${wecomConnections} where ${wecomConnections.botId} = ${setup.botId} and ${wecomConnections.holderId} = ${wecom.holderId} and ${wecomConnections.fence} = ${wecom.fence} and ${wecomConnections.leaseUntil} > clock_timestamp())`
									: sql`${wecomSetupSessions.probeHolderId} = ${wecom.holderId} and ${wecomSetupSessions.probeFence} = ${wecom.fence} and ${wecomSetupSessions.probeLeaseUntil} > clock_timestamp() and ${wecomSetupSessions.botVerifiedAt} > clock_timestamp() - interval '30 seconds'`,
							),
						)
						.returning({ sessionId: wecomSetupSessions.sessionId });
					if (activated.length !== 1) throw new StaleAgentConfigurationCommit();
					await transaction.insert(auditEvents).values({
						id: randomUUID(),
						traceId: wecom.sessionId,
						actorType: "system",
						actorId: "platform-worker",
						action: "wecom.setup_activated",
						targetType: "agent",
						targetId: plan.agentId,
						outcome: "succeeded",
						requestId: wecom.sessionId,
						agentId: plan.agentId,
					});
				}
				const retainedWecomReferences = configuration.channels
					.filter(
						(channel) =>
							channel.kind === "wecom_bot" || channel.kind === "wecom_app",
					)
					.map((channel) => channel.bindingReference);
				await transaction
					.update(wecomSetupSessions)
					.set({
						status: "cancelled",
						encryptedCredential: null,
						encryptedCallback: null,
					})
					.where(
						and(
							eq(wecomSetupSessions.agentId, plan.agentId),
							eq(wecomSetupSessions.status, "active"),
							...(retainedWecomReferences.length
								? [
										notInArray(
											wecomSetupSessions.sessionId,
											retainedWecomReferences,
										),
									]
								: []),
						),
					);
				await assertManualReleaseApproval();
				return { outcome: "committed" as const, result };
			});
		} catch (error) {
			if (error instanceof ReleaseApprovalRejected)
				return { outcome: "not_authorized" };
			if (
				checkManualReleaseBinding &&
				error instanceof TemplateCatalogSourceConflict
			)
				return { outcome: "stale" };
			if (error instanceof StaleAgentConfigurationCommit) {
				return { outcome: "stale" };
			}
			if (isPersonalRuntimeScopeConflict(error))
				return { outcome: "personal_runtime_shared" };
			if (
				error instanceof WorkspaceSnapshotBindingErrorV1 &&
				(error.code === "not_found" || error.code === "forbidden")
			)
				throw error;
			if (error instanceof AgentConfigurationStoreError) throw error;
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
