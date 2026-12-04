import { createHash } from "node:crypto";
import {
	parseAdmittedModel,
	parseChannelDecision,
	parseImageDecision,
	parseModelDecision,
	parseSecretDecision,
	sameModelConfiguration,
	sameSourceConfiguration,
} from "./agent-configuration-admission.js";
import {
	admitCurrentAuthorization,
	admitStandardTemplateRelease,
	systemNow,
} from "./agent-configuration-authorization.js";
import {
	accessTargetKey,
	parseActorContext,
	parseCommand,
	parseKeylessUpdateCommand,
	parseLegacyUpdateCommand,
	parseReleaseStandardTemplateCommand,
	parseSavedKeyUpdateCommand,
	parseUpgradeCustomImageCommand,
	parseUpgradeCustomManifestCommand,
} from "./agent-configuration-input.js";
import {
	agentConfigurationRuntimeInputChangedV1,
	customImageUpgradeRequestDigest,
	customManifestUpgradeRequestDigest,
	parseResult,
	parseTransactionCommitDecision,
	parseTransactionReadDecision,
	requestDigest,
	snapshotAgentConfigurationWritePlanV1,
} from "./agent-configuration-plan.js";
import {
	decodeAgentConfigurationRecord,
	parseStoredKeylessModel,
	requireAdmittedConfigurationPolicy,
} from "./agent-configuration-record.js";
import {
	type AgentConfigurationAccessPlanV1,
	type AgentConfigurationActorContextV1,
	type AgentConfigurationChangedFieldV1,
	type AgentConfigurationChannelAdmissionPortV1,
	AgentConfigurationError,
	type AgentConfigurationImageAdmissionPortV1,
	type AgentConfigurationModelAdmissionPortV1,
	type AgentConfigurationRecord,
	type AgentConfigurationRecordV2,
	type AgentConfigurationRelayKeyAttachmentV1,
	type AgentConfigurationResultV1,
	type AgentConfigurationSecretAdmissionPortV1,
	type AgentConfigurationTransactionPortV1,
	type AgentConfigurationUseCaseDependenciesV1,
	type AgentConfigurationUseCaseOptionsV1,
	type AgentConfigurationUseCaseV1,
	type AgentConfigurationWritePlanV1,
	type ReleaseStandardTemplateCommandV1,
	type StandardTemplateReleaseAuthorizationPortV1,
	type StandardTemplateReleaseTargetV1,
	type UpdateAgentConfigurationCommandV2,
	type UpdateAgentConfigurationCommandV3,
	type UpdateAgentConfigurationCommandV4,
} from "./agent-configuration-types.js";
import {
	compareText,
	idMaxBytes,
	invalidCommand,
	isText,
	maxSecretReplacements,
	sameValue,
} from "./agent-configuration-values.js";
import {
	AgentDefaultRelayKeyErrorV1,
	admitAgentDefaultRelayKeyModelsV1,
	isModelRelayRejectionV1,
} from "./agent-default-relay-key.js";
import { decideAgentAccessUpdatePolicy } from "./agent-management-access-policy.js";
import { admitAutomaticTemplatePublicationV1 } from "./automatic-template-publication.js";
import { platformIdempotencyV1 } from "./idempotency.js";
import {
	type PendingSecretRecordAttachmentResolverV1,
	type PendingSecretRecordAttachmentsV1,
	resolvePendingSecretRecordAttachmentsV1,
} from "./secret-record-attachments.js";
import { WorkspaceSnapshotBindingErrorV1 } from "./workspace-snapshot.js";

function isOwnerHandoffChanges(
	changes: UpdateAgentConfigurationCommandV2["changes"],
): boolean {
	const keys = Object.keys(changes);
	return (
		keys.length > 0 &&
		keys.every((key) => key === "coOwnerIds" || key === "availability")
	);
}

export { beginInitialAgentConfigurationAdmissionV1 } from "./agent-configuration-initial.js";
export {
	parseAgentConfigurationChangesV1,
	parseLegacyAgentConfigurationChangesV1,
	parseStandardTemplateReleaseTargetV1,
	validateLegacyInitialActionsV1,
} from "./agent-configuration-input.js";
export {
	agentConfigurationRuntimeInputChangedV1,
	snapshotAgentConfigurationWritePlanV1,
} from "./agent-configuration-plan.js";
export {
	decodeAgentConfigurationRecord,
	decodeAgentConfigurationRecordV2,
	decodeAgentConfigurationRecordV3,
} from "./agent-configuration-record.js";
export {
	type AdmittedInitialAgentConfigurationV1,
	type AgentConfigurationAccessAuthorityV1,
	type AgentConfigurationAccessPlanV1,
	type AgentConfigurationAccessTargetV1,
	type AgentConfigurationActionV1,
	type AgentConfigurationActorContextV1,
	type AgentConfigurationAuthorityContextV1,
	type AgentConfigurationAuthorizationAdmissionPortV1,
	type AgentConfigurationChangedFieldV1,
	type AgentConfigurationChannelAdmissionPortV1,
	type AgentConfigurationChannelChangeV1,
	type AgentConfigurationChannelKindV1,
	AgentConfigurationError,
	type AgentConfigurationErrorCode,
	type AgentConfigurationImageAdmissionPortV1,
	type AgentConfigurationModelAdmissionPortV1,
	type AgentConfigurationModelAdmissionPortV2,
	type AgentConfigurationModelInputV1,
	type AgentConfigurationModelInputV2,
	type AgentConfigurationModelOptionInputV1,
	type AgentConfigurationModelOptionV1,
	type AgentConfigurationModelOptionV2,
	type AgentConfigurationModelV1,
	type AgentConfigurationModelV2,
	type AgentConfigurationRecord,
	type AgentConfigurationRecordV1,
	type AgentConfigurationRecordV2,
	type AgentConfigurationRecordV3,
	type AgentConfigurationRelayKeyAttachmentV1,
	type AgentConfigurationResultV1,
	type AgentConfigurationSecretAdmissionPortV1,
	type AgentConfigurationSecretMetadataV1,
	type AgentConfigurationSecretReplacementInputV1,
	type AgentConfigurationSourceSelectionV1,
	type AgentConfigurationSourceV1,
	type AgentConfigurationTransactionPortV1,
	type AgentConfigurationUseCaseDependenciesV1,
	type AgentConfigurationUseCaseOptionsV1,
	type AgentConfigurationUseCaseV1,
	type AgentConfigurationWritePlanV1,
	type InitialAgentConfigurationAdmissionDependenciesV1,
	type InitialAgentConfigurationAdmissionHandleV1,
	type InitialAgentConfigurationCommandV2,
	type ReleaseStandardTemplateCommandV1,
	type StandardTemplateReleaseAuthorizationPortV1,
	type StandardTemplateReleaseAuthorizationV1,
	type StandardTemplateReleaseTargetV1,
	type UpdateAgentConfigurationCommandV2,
	type UpdateAgentConfigurationCommandV3,
	type UpdateAgentConfigurationCommandV4,
	type UpgradeCustomAgentImageCommandV1,
	type UpgradeCustomAgentManifestCommandV1,
} from "./agent-configuration-types.js";

function templateReleaseDigest(
	target: StandardTemplateReleaseTargetV1,
	actor: AgentConfigurationActorContextV1,
	automatic: boolean,
) {
	return platformIdempotencyV1.canonicalRequestDigest({
		schemaVersion: 1,
		operation: automatic
			? "standard_template.auto_publish.v1"
			: "standard_template.release_to_agent.v1",
		target: target as never,
		actorId: actor.actorId,
		rawRequestDigest: actor.rawRequestDigest,
	});
}

/** Read-only reconciliation for an unknown manual response, including an absent original record. */
export async function readStandardTemplateReleaseResultV1(
	commandInput: ReleaseStandardTemplateCommandV1,
	actorInput: AgentConfigurationActorContextV1,
	dependencies: {
		readonly transaction: Pick<AgentConfigurationTransactionPortV1, "read">;
		readonly authorization: StandardTemplateReleaseAuthorizationPortV1;
	},
): Promise<AgentConfigurationResultV1 | null> {
	const command = parseReleaseStandardTemplateCommand(commandInput);
	const actor = parseActorContext(actorInput);
	const { agentId } = command.target;
	const authorize = () =>
		admitStandardTemplateRelease(
			dependencies.authorization,
			command.target,
			{ requestId: command.requestId, traceId: command.traceId },
			actor,
			systemNow,
		);
	const initial = await authorize();
	let decision: Awaited<
		ReturnType<AgentConfigurationTransactionPortV1["read"]>
	>;
	try {
		decision = parseTransactionReadDecision(
			await dependencies.transaction.read({
				schemaVersion: 1,
				agentId,
				actorId: actor.actorId,
				idempotencyKey: command.idempotencyKey,
				requestDigest: templateReleaseDigest(command.target, actor, false),
			}),
			agentId,
		);
	} catch {
		throw new AgentConfigurationError("persistence_failed");
	}
	if (!sameValue(initial, await authorize()))
		throw new AgentConfigurationError("not_authorized");
	if (decision.outcome === "idempotency_conflict")
		throw new AgentConfigurationError("idempotency_conflict");
	return decision.outcome === "replayed" ? decision.result : null;
}

function createAgentConfigurationUseCaseV1Internal(
	dependencies: AgentConfigurationUseCaseDependenciesV1,
	resolveSecretRecordAttachments: boolean,
	options: AgentConfigurationUseCaseOptionsV1 = {},
): AgentConfigurationUseCaseV1 {
	const now = options.now ?? systemNow;
	if (
		dependencies.standardTemplateReleaseAuthorization &&
		dependencies.automaticTemplatePublicationAuthorization
	)
		throw new AgentConfigurationError("not_authorized");
	const admitRelease = (
		target: StandardTemplateReleaseTargetV1,
		command: { requestId: string; traceId: string },
		actor: AgentConfigurationActorContextV1,
	) =>
		dependencies.automaticTemplatePublicationAuthorization
			? admitAutomaticTemplatePublicationV1(
					dependencies.automaticTemplatePublicationAuthorization,
					target,
					command,
					actor,
				)
			: admitStandardTemplateRelease(
					dependencies.standardTemplateReleaseAuthorization,
					target,
					command,
					actor,
					now,
				);
	type ExecutionCommand = Pick<
		UpdateAgentConfigurationCommandV2,
		"agentId" | "idempotencyKey" | "requestId" | "traceId"
	>;
	const execute = async (
		command: ExecutionCommand,
		actorContext: AgentConfigurationActorContextV1,
		digest: string,
		changesFromCurrent: (
			current: AgentConfigurationRecord,
		) => UpdateAgentConfigurationCommandV2["changes"],
		preserveConnectionEnabled = false,
		attachment?: PendingSecretRecordAttachmentResolverV1,
		release?: StandardTemplateReleaseTargetV1,
		keyless?:
			| UpdateAgentConfigurationCommandV3
			| UpdateAgentConfigurationCommandV4,
		allowAdministratorRescue = false,
	): Promise<AgentConfigurationResultV1> => {
		const firstReleaseAuthority = release
			? await admitRelease(
					release,
					{ requestId: command.requestId, traceId: command.traceId },
					actorContext,
				)
			: undefined;
		if (!release)
			await admitCurrentAuthorization(
				dependencies.authorizationAdmission,
				{ ...command, accessOnly: allowAdministratorRescue },
				actorContext,
			);
		let readDecision: Awaited<
			ReturnType<AgentConfigurationTransactionPortV1["read"]>
		>;
		try {
			readDecision = parseTransactionReadDecision(
				await dependencies.transaction.read({
					schemaVersion: 1,
					agentId: command.agentId,
					actorId: actorContext.actorId,
					idempotencyKey: command.idempotencyKey,
					requestDigest: digest,
				}),
				command.agentId,
			);
		} catch {
			throw new AgentConfigurationError("persistence_failed");
		}
		const recheckRelease = async () => {
			if (!release || !firstReleaseAuthority) return;
			const latest = await admitRelease(
				release,
				{ requestId: command.requestId, traceId: command.traceId },
				actorContext,
			);
			const { authorizationRevision: initialRevision, ...initialBinding } =
				firstReleaseAuthority;
			const { authorizationRevision: currentRevision, ...currentBinding } =
				latest;
			if (!sameValue(initialBinding, currentBinding))
				throw new AgentConfigurationError("not_authorized");
			if (initialRevision !== currentRevision)
				throw new AgentConfigurationError("stale_revision");
		};
		if (readDecision.outcome === "replayed") {
			if (firstReleaseAuthority && !("publication" in firstReleaseAuthority))
				await recheckRelease();
			// A persisted idempotency result is authoritative even when the current
			// configuration revision has advanced since the original command.
			return parseResult(readDecision.result, command.agentId);
		}
		if (readDecision.outcome === "idempotency_conflict") {
			throw new AgentConfigurationError("idempotency_conflict");
		}
		if (
			readDecision.outcome === "missing" ||
			readDecision.record.configuration.agentId !== command.agentId
		) {
			throw new AgentConfigurationError("not_authorized");
		}
		const current = readDecision.record.configuration;
		if (keyless && current.revision !== keyless.expectedConfigurationRevision)
			throw new AgentConfigurationError("stale_revision");
		if (keyless && current.source.kind !== "standard")
			throw new AgentConfigurationError("not_admitted");
		const authorization = firstReleaseAuthority
			? {
					authorizationRevision: firstReleaseAuthority.authorizationRevision,
					accessAuthority: undefined,
				}
			: await admitCurrentAuthorization(
					dependencies.authorizationAdmission,
					{ ...command, accessOnly: allowAdministratorRescue },
					actorContext,
				);
		if (
			release &&
			authorization.authorizationRevision !==
				readDecision.record.authorizationRevision
		)
			throw new AgentConfigurationError("stale_revision");
		const changes = changesFromCurrent(current);
		// V3（无凭证）配置的模型集合只能由携带默认 Key 的 V3 命令更换；V2 形态命令
		// 只改变其他字段，结果保持 V3，不会降级成需要模型凭证的 V2（#2401）。
		if (
			!keyless &&
			current.schemaVersion === 3 &&
			changes.modelConfiguration !== undefined
		)
			throw new AgentConfigurationError("not_admitted");

		let accessUpdate: AgentConfigurationAccessPlanV1 | null = null;
		const changedFields: AgentConfigurationChangedFieldV1[] = [];
		if (
			changes.coOwnerIds !== undefined ||
			changes.availability !== undefined ||
			changes.applicationAvailability !== undefined
		) {
			const access = authorization.accessAuthority;
			if (
				!access ||
				access.state.agentId !== command.agentId ||
				access.actorContext.userId !== actorContext.actorId
			) {
				throw new AgentConfigurationError("dependency_unavailable");
			}
			// A whole application part comes from one read: a changed management
			// revision means it may miss entries written since (Spec §9.2.2).
			if (
				changes.applicationAvailability !== undefined &&
				changes.applicationAvailability.expectedManagementRevision !==
					access.state.revision
			)
				throw new AgentConfigurationError("stale_revision");
			// People and application entries form one scope (Spec §9.2.2): each part
			// keeps its current entries unless the command replaces that part.
			const desiredApplicationIds =
				changes.applicationAvailability?.applicationIds;
			const currentApplicationIds = access.state.availability.flatMap(
				(target) =>
					target.kind === "application" ? [target.applicationId] : [],
			);
			const desiredAvailability = [
				...(changes.availability ??
					access.state.availability.filter(
						({ kind }) => kind !== "application",
					)),
				...(desiredApplicationIds ?? currentApplicationIds).map(
					(applicationId) => ({
						kind: "application" as const,
						applicationId,
					}),
				),
			].toSorted((left, right) =>
				compareText(accessTargetKey(left), accessTargetKey(right)),
			);
			const addedApplicationIds = (desiredApplicationIds ?? []).filter(
				(applicationId) => !currentApplicationIds.includes(applicationId),
			);
			let confirmedApplicationIds: readonly string[] = [];
			if (addedApplicationIds.length > 0 && dependencies.applicationAdmission) {
				try {
					const confirmed =
						await dependencies.applicationAdmission.confirmActiveApplications({
							agentId: command.agentId,
							applicationIds: addedApplicationIds,
						});
					confirmedApplicationIds = addedApplicationIds.filter(
						(applicationId) => confirmed.includes(applicationId),
					);
				} catch {
					// Unconfirmable is rejected like a missing or disabled application.
					confirmedApplicationIds = [];
				}
			}
			let decision: ReturnType<typeof decideAgentAccessUpdatePolicy>;
			try {
				const desiredOwnerIds =
					changes.coOwnerIds === undefined
						? access.state.ownerIds
						: access.actorContext.isAdministrator
							? changes.coOwnerIds
							: [
									...new Set([actorContext.actorId, ...changes.coOwnerIds]),
								].toSorted(compareText);
				decision = decideAgentAccessUpdatePolicy(
					{
						schemaVersion: 1,
						agentId: command.agentId,
						expectedRevision: access.state.revision,
						desiredOwnerIds,
						desiredAvailability,
						requestId: command.requestId,
						traceId: command.traceId,
					},
					access.state,
					access.actorContext,
					access.authorityContext,
					confirmedApplicationIds,
				);
			} catch {
				throw new AgentConfigurationError("dependency_unavailable");
			}
			if (decision.outcome === "denied") {
				throw new AgentConfigurationError("not_authorized");
			}
			if (decision.outcome === "conflict") {
				if (decision.reason === "stale_revision") {
					throw new AgentConfigurationError("stale_revision");
				}
				if (decision.reason !== "no_change") {
					throw new AgentConfigurationError("not_admitted");
				}
			} else {
				const fragment = decision.planFragment;
				if (
					fragment.agentId !== command.agentId ||
					fragment.expectedRevision !== access.state.revision ||
					fragment.auditEvent.actorId !== actorContext.actorId ||
					fragment.auditEvent.subjectType !== "agent" ||
					fragment.auditEvent.subjectId !== command.agentId ||
					fragment.auditEvent.requestId !== command.requestId ||
					fragment.auditEvent.traceId !== command.traceId
				) {
					throw new AgentConfigurationError("dependency_unavailable");
				}
				accessUpdate = {
					schemaVersion: 1,
					fragmentType: "agent_access",
					agentId: fragment.agentId,
					expectedRevision: fragment.expectedRevision,
					ownerIds: fragment.ownerIds,
					availability: fragment.availability,
				};
				if (!sameValue(fragment.ownerIds, [...access.state.ownerIds].sort())) {
					changedFields.push("owners");
				}
				if (
					!sameValue(
						fragment.availability.map(accessTargetKey).sort(),
						access.state.availability.map(accessTargetKey).sort(),
					)
				) {
					changedFields.push("availability");
				}
			}
		}

		let source = current.source;
		if (changes.source) {
			let admission: Awaited<
				ReturnType<AgentConfigurationImageAdmissionPortV1["admitImage"]>
			>;
			try {
				admission = parseImageDecision(
					await dependencies.imageAdmission.admitImage({
						schemaVersion: 1,
						agentId: command.agentId,
						requestId: command.requestId,
						traceId: command.traceId,
						requested: structuredClone(changes.source),
					}),
				);
			} catch {
				throw new AgentConfigurationError("dependency_unavailable");
			}
			if (
				admission.status === "rejected" &&
				admission.reason === "multi_service_resource_cap_exceeded"
			)
				throw new AgentConfigurationError("resource_cap_exceeded");
			if (
				admission.status === "rejected" &&
				admission.reason === "platform_identity_entry_unavailable"
			)
				throw new AgentConfigurationError(
					"platform_identity_entry_unavailable",
				);
			const admittedSource =
				admission.status === "admitted" ? admission.source : current.source;
			const manifestBinding =
				admission.status === "admitted" ? admission.manifestBinding : undefined;
			const selectionMatches =
				changes.source.kind === admittedSource.kind &&
				(changes.source.kind === "standard"
					? admittedSource.kind === "standard" &&
						admittedSource.templateId === changes.source.templateId
					: admittedSource.kind === "custom" &&
						sameValue(
							admittedSource.workspaceSnapshots ?? [],
							changes.source.workspaceSnapshots ?? [],
						) &&
						admittedSource.interactionMode === changes.source.interactionMode &&
						(!("manifest" in changes.source) ||
							("manifest" in admittedSource &&
								manifestBinding?.requestedSha256 ===
									createHash("sha256")
										.update(changes.source.manifest)
										.digest("hex") &&
								manifestBinding.canonicalSha256 ===
									createHash("sha256")
										.update(admittedSource.manifest)
										.digest("hex"))) &&
						(changes.source.interactionMode === "platform-adapter" ||
							(admittedSource.interactionMode === "self-managed" &&
								admittedSource.identityResponsibility ===
									changes.source.identityResponsibility)));
			const preservesSourceKind =
				current.source.kind === admittedSource.kind &&
				(current.source.kind === "standard"
					? admittedSource.kind === "standard" &&
						(keyless !== undefined ||
							current.source.templateId === admittedSource.templateId)
					: admittedSource.kind === "custom" &&
						current.source.interactionMode === admittedSource.interactionMode);
			if (
				admission.status !== "admitted" ||
				admission.schemaVersion !== 1 ||
				admission.agentId !== command.agentId ||
				admission.requestId !== command.requestId ||
				!selectionMatches ||
				!preservesSourceKind ||
				(preserveConnectionEnabled &&
					admittedSource.connectionEnabled !== current.source.connectionEnabled)
			) {
				throw new AgentConfigurationError("not_admitted");
			}
			if (
				release &&
				(admittedSource.kind !== "standard" ||
					current.source.kind !== "standard" ||
					admittedSource.imageDigest !== release.targetImageDigest ||
					!sameValue(
						{
							...admittedSource,
							imageDigest: undefined,
							admissionRevision: undefined,
						},
						{
							...current.source,
							imageDigest: undefined,
							admissionRevision: undefined,
						},
					))
			)
				throw new AgentConfigurationError("not_admitted");
			if (sameSourceConfiguration(admittedSource, current.source)) {
				source = current.source;
			} else {
				source = admittedSource;
				changedFields.push("source");
			}
		}

		let modelConfiguration = current.modelConfiguration;
		if (keyless) {
			if (source.kind !== "standard" || !dependencies.keylessModelAdmission)
				throw new AgentConfigurationError("dependency_unavailable");
			let admitted: ReturnType<typeof parseStoredKeylessModel> | null;
			try {
				const decision = await dependencies.keylessModelAdmission.admitModels({
					agentId: command.agentId,
					requestId: command.requestId,
					traceId: command.traceId,
					source,
					requested: structuredClone(keyless.changes.modelConfiguration),
				});
				if (
					decision &&
					typeof decision === "object" &&
					"status" in decision &&
					decision.status === "rejected"
				) {
					if (decision.reason === "codex_model_profile_unsupported")
						throw new AgentConfigurationError("model_profile_unsupported");
					admitted = null;
				} else {
					admitted =
						decision === null ? null : parseStoredKeylessModel(decision);
				}
			} catch (error) {
				if (error instanceof AgentConfigurationError) throw error;
				throw new AgentConfigurationError("dependency_unavailable");
			}
			if (!admitted) throw new AgentConfigurationError("not_admitted");
			const { catalogRevision: _revision, ...selection } = admitted;
			if (!sameValue(selection, keyless.changes.modelConfiguration))
				throw new AgentConfigurationError("not_admitted");
			modelConfiguration = admitted;
			if (
				current.schemaVersion !== 3 ||
				!sameValue(modelConfiguration, current.modelConfiguration)
			)
				changedFields.push("modelConfiguration");
		} else if (changes.modelConfiguration) {
			if (current.schemaVersion !== 2)
				throw new AgentConfigurationError("not_admitted");
			if (source.kind !== "standard") {
				throw new AgentConfigurationError("not_admitted");
			}
			let admission: Awaited<
				ReturnType<AgentConfigurationModelAdmissionPortV1["admitModels"]>
			>;
			try {
				admission = parseModelDecision(
					await dependencies.modelAdmission.admitModels({
						schemaVersion: 1,
						agentId: command.agentId,
						requestId: command.requestId,
						traceId: command.traceId,
						source,
						requested: structuredClone(changes.modelConfiguration),
						current: structuredClone(current.modelConfiguration),
					}),
				);
			} catch {
				throw new AgentConfigurationError("dependency_unavailable");
			}
			if (
				admission.status === "rejected" &&
				admission.reason === "codex_model_profile_unsupported"
			)
				throw new AgentConfigurationError("model_profile_unsupported");
			if (
				admission.status !== "admitted" ||
				admission.schemaVersion !== 1 ||
				admission.agentId !== command.agentId ||
				admission.requestId !== command.requestId
			) {
				throw new AgentConfigurationError("not_admitted");
			}
			try {
				modelConfiguration = parseAdmittedModel(
					admission.configuration,
					changes.modelConfiguration,
					current.modelConfiguration,
				);
			} catch {
				throw new AgentConfigurationError("not_admitted");
			}
			if (
				sameModelConfiguration(modelConfiguration, current.modelConfiguration)
			) {
				modelConfiguration = current.modelConfiguration;
			} else {
				changedFields.push("modelConfiguration");
			}
		}

		let environment = current.environment;
		if (changes.environment) {
			if (
				source.kind === "standard" &&
				changes.environment.some(
					({ name }) =>
						!source.allowedEnvironmentKeys.includes(name) ||
						source.platformManagedKeys.includes(name),
				)
			) {
				throw new AgentConfigurationError("not_admitted");
			}
			environment = changes.environment;
			if (!sameValue(environment, current.environment)) {
				changedFields.push("environment");
			}
		}

		let secrets = current.secrets;
		if (changes.secrets) {
			if (
				source.kind === "standard" &&
				changes.secrets.some(
					({ name }) =>
						!source.allowedSecretKeys.includes(name) ||
						source.platformManagedKeys.includes(name),
				)
			) {
				throw new AgentConfigurationError("not_admitted");
			}
			if (changes.secrets.length > 0) {
				let admission: Awaited<
					ReturnType<AgentConfigurationSecretAdmissionPortV1["admitSecrets"]>
				>;
				try {
					admission = parseSecretDecision(
						await dependencies.secretAdmission.admitSecrets({
							schemaVersion: 1,
							agentId: command.agentId,
							requestId: command.requestId,
							traceId: command.traceId,
							requested: structuredClone(changes.secrets),
							current: structuredClone(current.secrets),
						}),
					);
				} catch {
					throw new AgentConfigurationError("dependency_unavailable");
				}
				if (
					admission.status !== "admitted" ||
					admission.schemaVersion !== 1 ||
					admission.agentId !== command.agentId ||
					admission.requestId !== command.requestId ||
					admission.secrets.length !== changes.secrets.length
				) {
					throw new AgentConfigurationError("not_admitted");
				}
				const requestedNames = new Set(changes.secrets.map(({ name }) => name));
				const replacements = new Map<
					string,
					AgentConfigurationRecordV2["secrets"][number]
				>();
				for (const metadata of admission.secrets) {
					if (
						!requestedNames.has(metadata.name) ||
						replacements.has(metadata.name)
					) {
						throw new AgentConfigurationError("not_admitted");
					}
					replacements.set(metadata.name, {
						name: metadata.name,
						secretId: metadata.secretId,
						version: metadata.version,
						isSet: metadata.isSet,
					});
				}
				const merged = new Map(
					current.secrets.map((metadata) => [metadata.name, metadata]),
				);
				for (const [name, metadata] of replacements) {
					merged.set(name, metadata);
				}
				if (merged.size > maxSecretReplacements) {
					throw new AgentConfigurationError("not_admitted");
				}
				secrets = [...merged.values()].toSorted((left, right) =>
					compareText(left.name, right.name),
				);
				if (!sameValue(secrets, current.secrets)) {
					changedFields.push("secrets");
				}
			}
		}

		let channels = current.channels;
		let channelRevision = current.channelRevision;
		if (changes.channels) {
			if (
				source.kind === "custom" &&
				source.interactionMode === "self-managed"
			) {
				throw new AgentConfigurationError("not_admitted");
			}
			let admission: Awaited<
				ReturnType<AgentConfigurationChannelAdmissionPortV1["admitChannels"]>
			>;
			try {
				admission = parseChannelDecision(
					await dependencies.channelAdmission.admitChannels({
						schemaVersion: 1,
						agentId: command.agentId,
						requestId: command.requestId,
						traceId: command.traceId,
						requested: structuredClone(changes.channels),
						current: structuredClone(current.channels),
					}),
				);
			} catch {
				throw new AgentConfigurationError("dependency_unavailable");
			}
			const admittedChannels =
				admission.status === "admitted" ? admission.channels : [];
			const expected = new Map(
				current.channels.map((binding) => [binding.kind, binding]),
			);
			for (const change of changes.channels) {
				if (change.enabled) {
					expected.set(change.kind, {
						kind: change.kind,
						bindingReference: change.bindingReference,
					});
				} else {
					expected.delete(change.kind);
				}
			}
			const expectedChannels = [...expected.values()].toSorted((left, right) =>
				compareText(left.kind, right.kind),
			);
			if (
				admission.status !== "admitted" ||
				admission.schemaVersion !== 1 ||
				admission.agentId !== command.agentId ||
				admission.requestId !== command.requestId ||
				!isText(admission.channelRevision, idMaxBytes) ||
				!sameValue(admittedChannels, expectedChannels)
			) {
				throw new AgentConfigurationError("not_admitted");
			}
			channels = admittedChannels;
			if (!sameValue(channels, current.channels)) {
				channelRevision = admission.channelRevision;
				changedFields.push("channels");
			}
		}

		requireAdmittedConfigurationPolicy({
			source,
			modelConfiguration,
			environment,
			secrets,
			channels,
		});

		if (keyless) {
			const field =
				"defaultRelayKey" in keyless ? "defaultRelayKey" : "modelConfiguration";
			if (!changedFields.includes(field)) changedFields.push(field);
		}
		changedFields.sort();
		if (changedFields.length === 0) {
			throw new AgentConfigurationError("no_change");
		}
		let occurredAt: Date;
		try {
			const milliseconds = Date.prototype.getTime.call(now());
			if (!Number.isFinite(milliseconds)) throw new Error();
			occurredAt = new Date(milliseconds);
		} catch {
			throw new AgentConfigurationError("persistence_failed");
		}
		const accessOnly = changedFields.every(
			(field) => field === "owners" || field === "availability",
		);
		// Owner changes must re-run preflight because active Secrets bind to Owners.
		const revisionUnchanged = changedFields.every(
			(field) => field === "availability",
		);
		// 只改渠道等非 Runtime 输入时推进配置修订，但不唤醒 Workload 调谐（ADR-0028）。
		const runtimeInputChanged =
			agentConfigurationRuntimeInputChangedV1(changedFields);
		const nextRevision = current.revision + (revisionUnchanged ? 0 : 1);
		if (!Number.isSafeInteger(nextRevision)) {
			throw new AgentConfigurationError("persistence_failed");
		}
		const configuration = decodeAgentConfigurationRecord({
			...current,
			schemaVersion: keyless || current.schemaVersion === 3 ? 3 : 2,
			revision: nextRevision,
			source,
			modelConfiguration,
			environment,
			secrets,
			channels,
			channelRevision,
		});
		const result: AgentConfigurationResultV1 = {
			schemaVersion: 1,
			agentId: command.agentId,
			revision: nextRevision,
			changedFields,
		};
		const plan: AgentConfigurationWritePlanV1 = {
			...(firstReleaseAuthority?.intent === "standard_template.release_to_agent"
				? {
						manualRelease: {
							releaseId: firstReleaseAuthority.target.releaseId,
							deploymentRevision: firstReleaseAuthority.deploymentRevision,
						},
					}
				: {}),
			...(firstReleaseAuthority && "expiresAtMs" in firstReleaseAuthority
				? { releaseExpiresAtMs: firstReleaseAuthority.expiresAtMs }
				: {}),
			...(firstReleaseAuthority && "publication" in firstReleaseAuthority
				? { automaticPublication: firstReleaseAuthority.publication }
				: {}),
			schemaVersion: 1,
			agentId: command.agentId,
			baseRevision: current.revision,
			nextRevision,
			expectedManagementRevision:
				authorization.accessAuthority?.state.revision ?? null,
			expectedAuthorizationRevision: readDecision.record.authorizationRevision,
			nextAuthorizationRevision: authorization.authorizationRevision,
			...(keyless?.schemaVersion === 4
				? { expectedDefaultRelayKeyVersion: keyless.expectedKeyVersion }
				: {}),
			configuration,
			accessUpdate,
			result,
			idempotency: {
				key: command.idempotencyKey,
				requestDigest: digest,
			},
			outboxIntent: !runtimeInputChanged
				? null
				: {
						operation: "agent.configuration.revised.v1",
						payload: {
							schemaVersion: 1,
							agentId: command.agentId,
							baseRevision: current.revision,
							configurationRevision: nextRevision,
							changedFields,
						},
						traceId: command.traceId,
						requestId: command.requestId,
						occurredAt,
					},
			auditEvent: {
				action: accessOnly
					? "agent.access.updated"
					: "agent.configuration.revised",
				actorId: actorContext.actorId,
				agentId: command.agentId,
				subjectType: "agent",
				subjectId: command.agentId,
				changedFields,
				traceId: command.traceId,
				requestId: command.requestId,
				occurredAt,
			},
		};
		let attachments: PendingSecretRecordAttachmentsV1 | undefined;
		if (resolveSecretRecordAttachments) {
			try {
				attachments = await resolvePendingSecretRecordAttachmentsV1({
					attachment,
					previousConfiguration: current,
					configuration: plan.configuration,
					ownerId: actorContext.actorId,
					occurredAt,
				});
			} catch {
				throw new AgentConfigurationError("dependency_unavailable");
			}
		}
		await recheckRelease();
		let defaultRelayKey: AgentConfigurationRelayKeyAttachmentV1 | undefined;
		if (keyless) {
			const ports = dependencies.defaultRelayKey;
			if (!ports) throw new AgentConfigurationError("dependency_unavailable");
			try {
				if (!("defaultRelayKey" in keyless)) {
					if (!ports.current)
						throw new AgentConfigurationError("dependency_unavailable");
					if (
						(await ports.current(command.agentId)) !==
						keyless.expectedKeyVersion
					)
						throw new AgentConfigurationError("key_version_conflict");
				} else {
					// 新 Key：已保存的组合保留原档位，全部用新 Key 真实验证（ADR-0029）。
					await admitAgentDefaultRelayKeyModelsV1({
						ports,
						keyValue: keyless.defaultRelayKey,
						configuration,
						ownedAgentId: current.agentId,
						previous: current.modelConfiguration,
					});
				}
				const identity = await ports.currentIdentity(command.traceId);
				if (
					!identity ||
					identity.userId !== actorContext.actorId ||
					identity.accountStatus !== "active"
				)
					throw new AgentConfigurationError("not_authorized");
				const expectedIdentityRevision =
					keyless.schemaVersion === 4
						? actorContext.identityRevision
						: authorization.authorizationRevision;
				if (identity.authorizationRevision !== expectedIdentityRevision)
					throw new AgentConfigurationError("stale_revision");
				if ("defaultRelayKey" in keyless)
					defaultRelayKey = {
						expectedVersion: keyless.expectedKeyVersion,
						encrypt: (binding) =>
							ports.encrypt(binding, keyless.defaultRelayKey),
					};
			} catch (error) {
				if (error instanceof AgentConfigurationError) throw error;
				if (isModelRelayRejectionV1(error)) throw error;
				if (
					error instanceof AgentDefaultRelayKeyErrorV1 &&
					error.code === "model_unsupported"
				)
					throw new AgentConfigurationError("model_profile_unsupported");
				if (
					error instanceof AgentDefaultRelayKeyErrorV1 &&
					error.code === "invalid_input"
				)
					throw new AgentConfigurationError("not_admitted");
				throw new AgentConfigurationError("dependency_unavailable");
			}
		}
		const releasePort = dependencies.standardTemplateReleaseAuthorization;
		const manualApproval =
			firstReleaseAuthority?.intent === "standard_template.release_to_agent"
				? firstReleaseAuthority
				: undefined;
		const checkManualReleaseBinding =
			manualApproval && releasePort
				? async () => {
						if (releasePort.isDeploymentBindingCurrent)
							return releasePort.isDeploymentBindingCurrent(
								manualApproval,
								command.traceId,
							);
						try {
							await recheckRelease();
							return true;
						} catch (error) {
							if (
								error instanceof AgentConfigurationError &&
								error.code === "not_authorized"
							)
								return false;
							throw error;
						}
					}
				: undefined;
		let decision: Awaited<
			ReturnType<AgentConfigurationTransactionPortV1["commit"]>
		>;
		try {
			const capturedPlan = snapshotAgentConfigurationWritePlanV1(plan);
			decision = parseTransactionCommitDecision(
				await dependencies.transaction.commit(
					capturedPlan,
					attachments,
					defaultRelayKey,
					checkManualReleaseBinding,
				),
				command.agentId,
			);
		} catch (error) {
			if (
				error instanceof WorkspaceSnapshotBindingErrorV1 &&
				(error.code === "not_found" || error.code === "forbidden")
			)
				throw new AgentConfigurationError("not_authorized");
			throw new AgentConfigurationError("persistence_failed");
		}
		if (decision.outcome === "stale") {
			throw new AgentConfigurationError("stale_revision");
		}
		if (decision.outcome === "not_authorized")
			throw new AgentConfigurationError("not_authorized");
		if (decision.outcome === "key_stale") {
			throw new AgentConfigurationError("key_version_conflict");
		}
		if (decision.outcome === "personal_runtime_shared") {
			throw new AgentConfigurationError("not_admitted");
		}
		if (decision.outcome === "idempotency_conflict") {
			throw new AgentConfigurationError("idempotency_conflict");
		}
		if (!sameValue(decision.result, plan.result)) {
			throw new AgentConfigurationError("persistence_failed");
		}
		return decision.result;
	};
	return {
		async releaseStandardTemplate(commandInput, actorContextInput) {
			const command = parseReleaseStandardTemplateCommand(commandInput);
			const actorContext = parseActorContext(actorContextInput);
			const digest = templateReleaseDigest(
				command.target,
				actorContext,
				!!dependencies.automaticTemplatePublicationAuthorization,
			);
			return execute(
				{ ...command, agentId: command.target.agentId },
				actorContext,
				digest,
				(current) => {
					const target = command.target;
					if (
						current.source.kind !== "standard" ||
						current.source.templateId !== target.templateId
					)
						throw new AgentConfigurationError("not_admitted");
					if (
						current.revision !== target.expectedConfigurationRevision ||
						current.source.imageDigest !== target.expectedImageDigest
					)
						throw new AgentConfigurationError("stale_revision");
					return {
						source: { kind: "standard", templateId: target.templateId },
					};
				},
				true,
				undefined,
				command.target,
			);
		},
		async update(commandInput, actorContextInput, attachment) {
			if (
				commandInput &&
				typeof commandInput === "object" &&
				Object.getOwnPropertyDescriptor(commandInput, "schemaVersion")
					?.value === 3
			) {
				const command = parseKeylessUpdateCommand(commandInput);
				const actor = parseActorContext(actorContextInput);
				const { modelConfiguration: _model, ...commonChanges } =
					command.changes;
				const digest = platformIdempotencyV1.canonicalRequestDigest({
					schemaVersion: 1,
					operation: "agent.configuration.update.v3",
					agentId: command.agentId,
					actorId: actor.actorId,
					rawRequestDigest: actor.rawRequestDigest,
					expectedConfigurationRevision: command.expectedConfigurationRevision,
					expectedKeyVersion: command.expectedKeyVersion,
					changes: command.changes as never,
				});
				return execute(
					command,
					actor,
					digest,
					() => commonChanges,
					false,
					attachment,
					undefined,
					command,
					isOwnerHandoffChanges(commonChanges),
				);
			}
			if (
				commandInput &&
				typeof commandInput === "object" &&
				Object.getOwnPropertyDescriptor(commandInput, "schemaVersion")
					?.value === 4
			) {
				const command = parseSavedKeyUpdateCommand(commandInput);
				const actor = parseActorContext(actorContextInput);
				if (actor.identityRevision === undefined)
					throw new AgentConfigurationError("invalid_command");
				const { modelConfiguration: _model, ...commonChanges } =
					command.changes;
				const digest = platformIdempotencyV1.canonicalRequestDigest({
					schemaVersion: 1,
					operation: "agent.configuration.update.v4",
					agentId: command.agentId,
					actorId: actor.actorId,
					rawRequestDigest: actor.rawRequestDigest,
					expectedConfigurationRevision: command.expectedConfigurationRevision,
					expectedKeyVersion: command.expectedKeyVersion,
					changes: command.changes as never,
				});
				return execute(
					command,
					actor,
					digest,
					() => commonChanges,
					false,
					attachment,
					undefined,
					command,
					isOwnerHandoffChanges(commonChanges),
				);
			}
			const command = parseCommand(commandInput);
			const actorContext = parseActorContext(actorContextInput);
			return await execute(
				command,
				actorContext,
				requestDigest(command, actorContext),
				() => command.changes,
				false,
				attachment,
				undefined,
				undefined,
				isOwnerHandoffChanges(command.changes),
			);
		},
		async replayLegacyV1(commandInput, actorContextInput) {
			const command = parseLegacyUpdateCommand(commandInput);
			const actorContext = parseActorContext(actorContextInput);
			return execute(
				command,
				actorContext,
				requestDigest(command, actorContext),
				() => invalidCommand(),
			);
		},

		async upgradeCustomImage(commandInput, actorContextInput) {
			const command = parseUpgradeCustomImageCommand(commandInput);
			const actorContext = parseActorContext(actorContextInput);
			return await execute(
				command,
				actorContext,
				customImageUpgradeRequestDigest(command, actorContext),
				(current) => {
					if (current.source.kind !== "custom") {
						throw new AgentConfigurationError("not_admitted");
					}
					if ("manifest" in current.source) {
						throw new AgentConfigurationError("not_admitted");
					}
					if (current.source.interactionMode === "self-managed") {
						const identityResponsibility =
							current.source.identityResponsibility;
						if (identityResponsibility === undefined) {
							throw new AgentConfigurationError("persistence_failed");
						}
						return {
							source: {
								kind: "custom",
								...(current.source.workspaceSnapshots === undefined
									? {}
									: { workspaceSnapshots: current.source.workspaceSnapshots }),
								imageReference: command.imageReference,
								interactionMode: "self-managed",
								identityResponsibility,
							},
						};
					}
					return {
						source: {
							kind: "custom",
							...(current.source.workspaceSnapshots === undefined
								? {}
								: { workspaceSnapshots: current.source.workspaceSnapshots }),
							imageReference: command.imageReference,
							interactionMode: "platform-adapter",
						},
					};
				},
				true,
			);
		},
		async upgradeCustomManifest(commandInput, actorContextInput) {
			const command = parseUpgradeCustomManifestCommand(commandInput);
			const actorContext = parseActorContext(actorContextInput);
			return await execute(
				command,
				actorContext,
				customManifestUpgradeRequestDigest(command, actorContext),
				(current) => {
					if (
						current.source.kind !== "custom" ||
						!("manifest" in current.source)
					)
						throw new AgentConfigurationError("not_admitted");
					return {
						source: {
							kind: "custom",
							...(current.source.workspaceSnapshots === undefined
								? {}
								: { workspaceSnapshots: current.source.workspaceSnapshots }),
							manifest: command.manifest,
							interactionMode: "self-managed",
							identityResponsibility: "self-managed",
						},
					};
				},
				true,
			);
		},
	};
}

export function createAgentConfigurationUseCaseV1(
	dependencies: AgentConfigurationUseCaseDependenciesV1,
	options: AgentConfigurationUseCaseOptionsV1 = {},
): AgentConfigurationUseCaseV1 {
	return createAgentConfigurationUseCaseV1Internal(dependencies, true, options);
}

export async function captureAgentConfigurationWritePlanV1(input: {
	readonly command:
		| UpdateAgentConfigurationCommandV2
		| UpdateAgentConfigurationCommandV3
		| UpdateAgentConfigurationCommandV4;
	readonly actorContext: AgentConfigurationActorContextV1;
	readonly current: AgentConfigurationRecord;
	readonly authorizationRevision: string;
	readonly dependencies: Omit<
		AgentConfigurationUseCaseDependenciesV1,
		"transaction"
	>;
	readonly now?: () => Date;
}): Promise<{
	plan: AgentConfigurationWritePlanV1 | null;
	defaultRelayKey?: AgentConfigurationRelayKeyAttachmentV1;
}> {
	let captured: AgentConfigurationWritePlanV1 | undefined;
	let defaultRelayKey: AgentConfigurationRelayKeyAttachmentV1 | undefined;
	const useCase = createAgentConfigurationUseCaseV1Internal(
		{
			...input.dependencies,
			transaction: {
				async read() {
					return {
						outcome: "ready" as const,
						record: {
							schemaVersion: 1 as const,
							configuration: input.current,
							authorizationRevision: input.authorizationRevision,
						},
					};
				},
				async commit(plan, _attachments, key) {
					defaultRelayKey = key;
					captured = snapshotAgentConfigurationWritePlanV1(plan);
					return { outcome: "committed" as const, result: plan.result };
				},
			},
		},
		false,
		{ now: input.now },
	);
	try {
		await useCase.update(input.command, input.actorContext);
	} catch (error) {
		if (
			error instanceof AgentConfigurationError &&
			error.code === "no_change"
		) {
			return { plan: null };
		}
		throw error;
	}
	return {
		plan: captured ?? null,
		...(defaultRelayKey ? { defaultRelayKey } : {}),
	};
}
