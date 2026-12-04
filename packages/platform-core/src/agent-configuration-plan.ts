import { TemplatePublicationCommitV1Schema } from "@agent-infra/contracts/pilot";
import {
	accessTargetKey,
	parseAvailabilityScope,
	parseOwnerIds,
} from "./agent-configuration-input.js";
import {
	decodeAgentConfigurationRecord,
	requireAdmittedConfigurationPolicy,
} from "./agent-configuration-record.js";
import type {
	AgentConfigurationAccessPlanV1,
	AgentConfigurationActorContextV1,
	AgentConfigurationChangedFieldV1,
	AgentConfigurationResultV1,
	AgentConfigurationTransactionPortV1,
	AgentConfigurationWritePlanV1,
	LegacyUpdateAgentConfigurationCommandV1,
	UpdateAgentConfigurationCommandV2,
	UpgradeCustomAgentImageCommandV1,
	UpgradeCustomAgentManifestCommandV1,
} from "./agent-configuration-types.js";
import {
	denseArray,
	exactObject,
	idMaxBytes,
	invalidCommand,
	isText,
	maxAccessTargets,
	persistenceValue,
	sameValue,
} from "./agent-configuration-values.js";
import {
	requireAgentManagementExactKeys,
	snapshotAgentManagementDataObject,
	snapshotAgentManagementDenseArray,
} from "./agent-management-input.js";
import { platformIdempotencyV1 } from "./idempotency.js";
import { parseSkillHubAgentBindingWriteV1 } from "./skill-hub-agent-binding.js";

/**
 * ADR-0028 的非 Runtime 输入：Worker、RuntimeHost 与 Session Sandbox 都不读取的已变更字段。
 * 可用范围本身不产生配置修订。新增字段默认属于 Runtime 输入；把字段移入本集合前，
 * 须先证明上述消费方都不读取它，并同步更新 ADR-0028 与工程 Spec §10.2。
 */
const nonRuntimeConfigurationFieldsV1: ReadonlySet<AgentConfigurationChangedFieldV1> =
	new Set(["availability", "channels"]);

/**
 * 本次修订是否改变了 Runtime 输入。为真时 Runtime 修订等于本修订号，并写入 Workload
 * 调谐 outbox；为假时继承上一修订的 Runtime 修订（ADR-0028）。
 */
export function agentConfigurationRuntimeInputChangedV1(
	changedFields: readonly AgentConfigurationChangedFieldV1[],
): boolean {
	return changedFields.some(
		(field) => !nonRuntimeConfigurationFieldsV1.has(field),
	);
}

export function requestDigest(
	command:
		| UpdateAgentConfigurationCommandV2
		| LegacyUpdateAgentConfigurationCommandV1,
	actor: AgentConfigurationActorContextV1,
): string {
	try {
		return platformIdempotencyV1.canonicalRequestDigest({
			schemaVersion: 1,
			operation:
				command.schemaVersion === 1
					? "agent.configuration.update.v1"
					: "agent.configuration.update.v2",
			agentId: command.agentId,
			actorId: actor.actorId,
			rawRequestDigest: actor.rawRequestDigest,
			changes: command.changes as never,
		});
	} catch {
		invalidCommand();
	}
}

export function customImageUpgradeRequestDigest(
	command: UpgradeCustomAgentImageCommandV1,
	actor: AgentConfigurationActorContextV1,
): string {
	try {
		return platformIdempotencyV1.canonicalRequestDigest({
			schemaVersion: 1,
			operation: "agent.configuration.custom-image.upgrade.v1",
			agentId: command.agentId,
			actorId: actor.actorId,
			rawRequestDigest: actor.rawRequestDigest,
			imageReference: command.imageReference,
		});
	} catch {
		invalidCommand();
	}
}

export function customManifestUpgradeRequestDigest(
	command: UpgradeCustomAgentManifestCommandV1,
	actor: AgentConfigurationActorContextV1,
): string {
	try {
		return platformIdempotencyV1.canonicalRequestDigest({
			schemaVersion: 1,
			operation: "agent.configuration.custom-manifest.upgrade.v1",
			agentId: command.agentId,
			actorId: actor.actorId,
			rawRequestDigest: actor.rawRequestDigest,
			manifest: command.manifest,
		});
	} catch {
		invalidCommand();
	}
}

export function parseResult(
	input: unknown,
	agentId: string,
): AgentConfigurationResultV1 {
	return persistenceValue(() => {
		const result = exactObject(input, [
			"schemaVersion",
			"agentId",
			"revision",
			"changedFields",
		]);
		const changedFields = denseArray(result.changedFields, 10);
		if (
			result.schemaVersion !== 1 ||
			result.agentId !== agentId ||
			typeof result.revision !== "number" ||
			!Number.isSafeInteger(result.revision) ||
			result.revision < 0 ||
			changedFields.length === 0 ||
			new Set(changedFields).size !== changedFields.length ||
			!sameValue(changedFields, [...changedFields].sort()) ||
			changedFields.some(
				(field) =>
					!(
						[
							"defaultRelayKey",
							"source",
							"environment",
							"modelConfiguration",
							"secrets",
							"actions",
							"channels",
							"owners",
							"availability",
							"skills",
						] as readonly unknown[]
					).includes(field),
			)
		) {
			invalidCommand();
		}
		return {
			schemaVersion: 1,
			agentId,
			revision: result.revision,
			changedFields: changedFields as AgentConfigurationChangedFieldV1[],
		};
	});
}

function configurationPlanObject(
	input: unknown,
	keys: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	return persistenceValue(() => {
		const values = snapshotAgentManagementDataObject(input);
		const allowed = new Set([...keys, ...optional]);
		if (
			keys.some((key) => !Object.hasOwn(values, key)) ||
			Object.keys(values).some((key) => !allowed.has(key))
		)
			throw new Error();
		return values;
	});
}

function configurationPlanDate(input: unknown): Date {
	return persistenceValue(() => {
		const milliseconds = Date.prototype.getTime.call(input);
		if (!Number.isFinite(milliseconds)) throw new Error();
		return new Date(milliseconds);
	});
}

function snapshotConfigurationAccessPlanV1(
	input: unknown,
	agentId: string,
): AgentConfigurationAccessPlanV1 | null {
	if (input === null) return null;
	return persistenceValue(() => {
		const values = configurationPlanObject(input, [
			"schemaVersion",
			"fragmentType",
			"agentId",
			"expectedRevision",
			"ownerIds",
			"availability",
		]);
		const ownerInputs = snapshotAgentManagementDenseArray(
			values.ownerIds,
			maxAccessTargets,
		);
		const ownerIds = parseOwnerIds(ownerInputs);
		const availabilityInputs = snapshotAgentManagementDenseArray(
			values.availability,
			maxAccessTargets,
		);
		const availability = parseAvailabilityScope(availabilityInputs);
		if (
			values.schemaVersion !== 1 ||
			values.fragmentType !== "agent_access" ||
			values.agentId !== agentId ||
			!Number.isSafeInteger(values.expectedRevision) ||
			(values.expectedRevision as number) < 0 ||
			ownerIds.length === 0 ||
			new Set(ownerIds).size !== ownerIds.length ||
			new Set(availability.map(accessTargetKey)).size !== availability.length ||
			!sameValue(ownerInputs, ownerIds) ||
			!sameValue(availabilityInputs, availability)
		) {
			throw new Error();
		}
		return {
			schemaVersion: 1,
			fragmentType: "agent_access",
			agentId,
			expectedRevision: values.expectedRevision as number,
			ownerIds,
			availability,
		};
	});
}

export function snapshotAgentConfigurationWritePlanV1(
	input: unknown,
): AgentConfigurationWritePlanV1 {
	return persistenceValue(() => {
		const values = configurationPlanObject(
			input,
			[
				"schemaVersion",
				"agentId",
				"baseRevision",
				"nextRevision",
				"expectedManagementRevision",
				"expectedAuthorizationRevision",
				"nextAuthorizationRevision",
				"configuration",
				"accessUpdate",
				"result",
				"idempotency",
				"outboxIntent",
				"auditEvent",
			],
			[
				"skillBindings",
				"automaticPublication",
				"releaseExpiresAtMs",
				"manualRelease",
				"expectedDefaultRelayKeyVersion",
			],
		);
		if (!isText(values.agentId, idMaxBytes)) throw new Error();
		const agentId = values.agentId;
		const automaticPublication = Object.hasOwn(values, "automaticPublication")
			? TemplatePublicationCommitV1Schema.parse(values.automaticPublication)
			: undefined;
		const stamp = Object.hasOwn(values, "manualRelease")
			? exactObject(values.manualRelease, ["releaseId", "deploymentRevision"])
			: undefined;
		let manualRelease: AgentConfigurationWritePlanV1["manualRelease"];
		if (stamp) {
			if (
				!isText(stamp.releaseId, idMaxBytes) ||
				!isText(stamp.deploymentRevision, idMaxBytes)
			)
				throw new Error();
			manualRelease = {
				releaseId: stamp.releaseId,
				deploymentRevision: stamp.deploymentRevision,
			};
		}
		const releaseExpiresAtMs = values.releaseExpiresAtMs;
		const expectedKeyVersion = values.expectedDefaultRelayKeyVersion;
		if (
			Object.hasOwn(values, "releaseExpiresAtMs") &&
			(typeof releaseExpiresAtMs !== "number" ||
				!Number.isSafeInteger(releaseExpiresAtMs) ||
				!Number.isFinite(new Date(releaseExpiresAtMs).getTime()))
		)
			throw new Error();
		const configuration = decodeAgentConfigurationRecord(values.configuration);
		requireAdmittedConfigurationPolicy(configuration);
		const result = parseResult(values.result, agentId);
		if (
			(releaseExpiresAtMs !== undefined || manualRelease !== undefined) &&
			(automaticPublication ||
				configuration.source.kind !== "standard" ||
				result.changedFields.length !== 1 ||
				result.changedFields[0] !== "source")
		)
			throw new Error();
		const accessUpdate = snapshotConfigurationAccessPlanV1(
			values.accessUpdate,
			agentId,
		);
		const skillBindings = Object.hasOwn(values, "skillBindings")
			? parseSkillHubAgentBindingWriteV1(values.skillBindings)
			: undefined;
		const idempotency = configurationPlanObject(
			values.idempotency,
			["key", "requestDigest"],
			["scopeType", "commandType"],
		);
		const audit = configurationPlanObject(values.auditEvent, [
			"action",
			"actorId",
			"agentId",
			"subjectType",
			"subjectId",
			"changedFields",
			"traceId",
			"requestId",
			"occurredAt",
		]);
		const auditChangedFields = snapshotAgentManagementDenseArray(
			audit.changedFields,
			10,
		);
		const auditOccurredAt = configurationPlanDate(audit.occurredAt);
		const accessFields = result.changedFields.filter(
			(field) => field === "owners" || field === "availability",
		);
		const accessOnly = accessFields.length === result.changedFields.length;
		const revisionUnchanged = result.changedFields.every(
			(field) => field === "availability",
		);
		const runtimeInputChanged = agentConfigurationRuntimeInputChangedV1(
			result.changedFields,
		);
		const expectedAction = accessOnly
			? "agent.access.updated"
			: "agent.configuration.revised";
		if (
			values.schemaVersion !== 1 ||
			![2, 3].includes(
				snapshotAgentManagementDataObject(values.configuration)
					.schemaVersion as number,
			) ||
			result.changedFields.includes("actions") ||
			// 替换默认 Key 只会产生 V3；V3 计划也可以不替换 Key（保持 V3 的其他变更），
			// 其基线必须同为 V3，由提交边界核对（#2401）。
			(result.changedFields.includes("defaultRelayKey") &&
				configuration.schemaVersion !== 3) ||
			(Object.hasOwn(values, "expectedDefaultRelayKeyVersion") &&
				(typeof expectedKeyVersion !== "number" ||
					!Number.isSafeInteger(expectedKeyVersion) ||
					expectedKeyVersion < 1 ||
					configuration.schemaVersion !== 3 ||
					!result.changedFields.includes("modelConfiguration") ||
					result.changedFields.includes("defaultRelayKey"))) ||
			!Number.isSafeInteger(values.baseRevision) ||
			(values.baseRevision as number) < 1 ||
			!Number.isSafeInteger(values.nextRevision) ||
			values.nextRevision !==
				(values.baseRevision as number) + (revisionUnchanged ? 0 : 1) ||
			(values.expectedManagementRevision !== null &&
				(!Number.isSafeInteger(values.expectedManagementRevision) ||
					(values.expectedManagementRevision as number) < 0)) ||
			(accessUpdate !== null &&
				accessUpdate.expectedRevision !== values.expectedManagementRevision) ||
			!isText(values.expectedAuthorizationRevision, idMaxBytes) ||
			!isText(values.nextAuthorizationRevision, idMaxBytes) ||
			configuration.agentId !== agentId ||
			configuration.revision !== values.nextRevision ||
			result.revision !== values.nextRevision ||
			!isText(idempotency.key, 128) ||
			!/^[A-Za-z0-9._~-]{1,128}$/.test(idempotency.key) ||
			typeof idempotency.requestDigest !== "string" ||
			!/^[a-f0-9]{64}$/.test(idempotency.requestDigest) ||
			audit.action !== expectedAction ||
			!isText(audit.actorId, idMaxBytes) ||
			audit.agentId !== agentId ||
			audit.subjectType !== "agent" ||
			audit.subjectId !== agentId ||
			!sameValue(auditChangedFields, result.changedFields) ||
			(skillBindings !== undefined) !==
				result.changedFields.includes("skills") ||
			(skillBindings !== undefined &&
				skillBindings.agentVersion.length === 0) ||
			!isText(audit.traceId, idMaxBytes) ||
			!isText(audit.requestId, idMaxBytes) ||
			accessFields.length > 0 !== (accessUpdate !== null)
		) {
			throw new Error();
		}
		let outboxIntent: AgentConfigurationWritePlanV1["outboxIntent"] = null;
		// 只改非 Runtime 输入（如渠道）时仍写配置修订与审计，但不唤醒 Workload 调谐（ADR-0028）。
		if (!runtimeInputChanged) {
			if (values.outboxIntent !== null) throw new Error();
		} else {
			const outbox = configurationPlanObject(values.outboxIntent, [
				"operation",
				"payload",
				"traceId",
				"requestId",
				"occurredAt",
			]);
			const payload = configurationPlanObject(outbox.payload, [
				"schemaVersion",
				"agentId",
				"baseRevision",
				"configurationRevision",
				"changedFields",
			]);
			const payloadChangedFields = snapshotAgentManagementDenseArray(
				payload.changedFields,
				10,
			);
			const occurredAt = configurationPlanDate(outbox.occurredAt);
			if (
				outbox.operation !== "agent.configuration.revised.v1" ||
				payload.schemaVersion !== 1 ||
				payload.agentId !== agentId ||
				payload.baseRevision !== values.baseRevision ||
				payload.configurationRevision !== values.nextRevision ||
				!sameValue(payloadChangedFields, result.changedFields) ||
				outbox.traceId !== audit.traceId ||
				outbox.requestId !== audit.requestId ||
				occurredAt.getTime() !== auditOccurredAt.getTime()
			) {
				throw new Error();
			}
			outboxIntent = {
				operation: "agent.configuration.revised.v1",
				payload: {
					schemaVersion: 1,
					agentId,
					baseRevision: values.baseRevision as number,
					configurationRevision: values.nextRevision as number,
					changedFields: result.changedFields,
				},
				traceId: audit.traceId,
				requestId: audit.requestId,
				occurredAt,
			};
		}
		return {
			schemaVersion: 1,
			agentId,
			...(automaticPublication ? { automaticPublication } : {}),
			...(manualRelease ? { manualRelease } : {}),
			...(typeof releaseExpiresAtMs === "number" ? { releaseExpiresAtMs } : {}),
			baseRevision: values.baseRevision as number,
			nextRevision: values.nextRevision as number,
			expectedManagementRevision: values.expectedManagementRevision as
				| number
				| null,
			expectedAuthorizationRevision: values.expectedAuthorizationRevision,
			nextAuthorizationRevision: values.nextAuthorizationRevision,
			...(typeof expectedKeyVersion === "number"
				? { expectedDefaultRelayKeyVersion: expectedKeyVersion }
				: {}),
			configuration,
			accessUpdate,
			result,
			idempotency: {
				key: idempotency.key,
				requestDigest: idempotency.requestDigest,
				...(typeof idempotency.scopeType !== "string"
					? {}
					: { scopeType: idempotency.scopeType }),
				...(typeof idempotency.commandType !== "string"
					? {}
					: { commandType: idempotency.commandType }),
			},
			...(skillBindings === undefined ? {} : { skillBindings }),
			outboxIntent,
			auditEvent: {
				action: expectedAction,
				actorId: audit.actorId,
				agentId,
				subjectType: "agent",
				subjectId: agentId,
				changedFields: result.changedFields,
				traceId: audit.traceId,
				requestId: audit.requestId,
				occurredAt: auditOccurredAt,
			},
		};
	});
}

export function parseTransactionReadDecision(
	input: unknown,
	agentId: string,
): Awaited<ReturnType<AgentConfigurationTransactionPortV1["read"]>> {
	return persistenceValue(() => {
		const base = exactObject(input, ["outcome"], ["record", "result"]);
		if (base.outcome === "ready") {
			requireAgentManagementExactKeys(base, ["outcome", "record"]);
			const record = exactObject(base.record, [
				"schemaVersion",
				"configuration",
				"authorizationRevision",
			]);
			if (
				record.schemaVersion !== 1 ||
				!isText(record.authorizationRevision, idMaxBytes)
			) {
				invalidCommand();
			}
			return {
				outcome: "ready",
				record: {
					schemaVersion: 1,
					configuration: decodeAgentConfigurationRecord(record.configuration),
					authorizationRevision: record.authorizationRevision,
				},
			};
		}
		if (base.outcome === "replayed") {
			requireAgentManagementExactKeys(base, ["outcome", "result"]);
			return { outcome: "replayed", result: parseResult(base.result, agentId) };
		}
		if (base.outcome === "missing" || base.outcome === "idempotency_conflict") {
			requireAgentManagementExactKeys(base, ["outcome"]);
			return { outcome: base.outcome };
		}
		invalidCommand();
	});
}

export function parseTransactionCommitDecision(
	input: unknown,
	agentId: string,
): Awaited<ReturnType<AgentConfigurationTransactionPortV1["commit"]>> {
	return persistenceValue(() => {
		const base = exactObject(input, ["outcome"], ["result"]);
		if (base.outcome === "committed" || base.outcome === "replayed") {
			requireAgentManagementExactKeys(base, ["outcome", "result"]);
			return {
				outcome: base.outcome,
				result: parseResult(base.result, agentId),
			};
		}
		if (
			base.outcome === "stale" ||
			base.outcome === "key_stale" ||
			base.outcome === "not_authorized" ||
			base.outcome === "personal_runtime_shared" ||
			base.outcome === "idempotency_conflict"
		) {
			requireAgentManagementExactKeys(base, ["outcome"]);
			return { outcome: base.outcome };
		}
		invalidCommand();
	});
}
