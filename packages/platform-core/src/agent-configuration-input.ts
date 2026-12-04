import { Buffer } from "node:buffer";
import type {
	AgentConfigurationAccessTargetV1,
	AgentConfigurationActionV1,
	AgentConfigurationActorContextV1,
	AgentConfigurationChannelChangeV1,
	AgentConfigurationChannelKindV1,
	AgentConfigurationModelInputV1,
	AgentConfigurationModelInputV2,
	AgentConfigurationModelOptionInputV1,
	AgentConfigurationRecordV2,
	AgentConfigurationSecretReplacementInputV1,
	AgentConfigurationSourceSelectionV1,
	AgentConfigurationSourceV1,
	InitialAgentConfigurationCommand,
	LegacyUpdateAgentConfigurationCommandV1,
	ReleaseStandardTemplateCommandV1,
	StandardTemplateReleaseTargetV1,
	UpdateAgentConfigurationCommandV2,
	UpdateAgentConfigurationCommandV3,
	UpdateAgentConfigurationCommandV4,
	UpgradeCustomAgentImageCommandV1,
	UpgradeCustomAgentManifestCommandV1,
	WorkspaceSnapshotBindingV1,
} from "./agent-configuration-types.js";
import {
	compareText,
	denseArray,
	environmentNamePattern,
	exactObject,
	idMaxBytes,
	imageDigestPattern,
	invalidCommand,
	isText,
	maxAccessTargets,
	maxActions,
	maxChannelChanges,
	maxEnvironmentEntries,
	maxModelOptions,
	maxReasoningLevels,
	maxSecretReplacements,
	valueMaxBytes,
} from "./agent-configuration-values.js";

const workspaceSnapshotNamePattern = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const workspaceSnapshotMountRoots = ["/workspace", "/tmp", "/data"];
function parseWorkspaceSnapshots(input: unknown): WorkspaceSnapshotBindingV1[] {
	if (input === undefined) return [];
	const values = denseArray(input, 4).map((entry) => {
		const value = exactObject(entry, ["snapshotId", "name"]);
		if (
			!isText(value.snapshotId, idMaxBytes) ||
			!isText(value.name, 63) ||
			!workspaceSnapshotNamePattern.test(value.name) ||
			workspaceSnapshotMountRoots.some(
				(root) => `/opt/agent/workspaces/${value.name}` === root,
			)
		)
			invalidCommand();
		return { snapshotId: value.snapshotId, name: value.name };
	});
	if (new Set(values.map(({ name }) => name)).size !== values.length)
		invalidCommand();
	return values.toSorted((left, right) => compareText(left.name, right.name));
}

function parseModelConfiguration(
	input: unknown,
): AgentConfigurationModelInputV1 {
	return parseModelConfigurationVersion(
		input,
		false,
	) as AgentConfigurationModelInputV1;
}

function parseModelConfigurationVersion(
	input: unknown,
	keyless: boolean,
): AgentConfigurationModelInputV2 {
	const values = exactObject(input, [
		"options",
		"defaultOptionId",
		"defaultReasoningLevel",
	]);
	const inputs = denseArray(values.options, maxModelOptions);
	if (
		inputs.length === 0 ||
		!isText(values.defaultOptionId, idMaxBytes) ||
		!isText(values.defaultReasoningLevel, idMaxBytes)
	) {
		invalidCommand();
	}
	const options: (Omit<
		AgentConfigurationModelOptionInputV1,
		"replaceCredential"
	> & { replaceCredential?: boolean })[] = [];
	const optionIds = new Set<string>();
	for (const inputOption of inputs) {
		const option = exactObject(inputOption, [
			"optionId",
			"endpointId",
			"modelId",
			"reasoningLevels",
			...(keyless ? [] : ["replaceCredential"]),
		]);
		if (
			!isText(option.optionId, idMaxBytes) ||
			!isText(option.endpointId, idMaxBytes) ||
			!isText(option.modelId, idMaxBytes) ||
			(!keyless && typeof option.replaceCredential !== "boolean") ||
			optionIds.has(option.optionId)
		) {
			invalidCommand();
		}
		const reasoningInputs = denseArray(
			option.reasoningLevels,
			maxReasoningLevels,
		);
		const reasoningLevels = reasoningInputs.map((level) => {
			if (!isText(level, idMaxBytes)) invalidCommand();
			return level;
		});
		if (
			reasoningLevels.length === 0 ||
			new Set(reasoningLevels).size !== reasoningLevels.length
		) {
			invalidCommand();
		}
		optionIds.add(option.optionId);
		options.push({
			optionId: option.optionId,
			endpointId: option.endpointId,
			modelId: option.modelId,
			reasoningLevels: reasoningLevels.toSorted(),
			...(keyless
				? {}
				: { replaceCredential: option.replaceCredential as boolean }),
		});
	}
	const defaultOption = options.find(
		({ optionId }) => optionId === values.defaultOptionId,
	);
	if (!defaultOption?.reasoningLevels.includes(values.defaultReasoningLevel)) {
		invalidCommand();
	}
	return {
		options: options.toSorted((left, right) =>
			compareText(left.optionId, right.optionId),
		),
		defaultOptionId: values.defaultOptionId,
		defaultReasoningLevel: values.defaultReasoningLevel,
	};
}

function parseSourceSelection(
	input: unknown,
): AgentConfigurationSourceSelectionV1 {
	const base = exactObject(
		input,
		["kind"],
		[
			"templateId",
			"templateRevision",
			"imageReference",
			"manifest",
			"interactionMode",
			"identityResponsibility",
			"workspaceSnapshots",
		],
	);
	if (base.kind === "standard") {
		if (
			!isText(base.templateId, idMaxBytes) ||
			base.workspaceSnapshots !== undefined ||
			(base.templateRevision !== undefined &&
				!isText(base.templateRevision, idMaxBytes)) ||
			Object.keys(base).length !== (base.templateRevision === undefined ? 2 : 3)
		) {
			invalidCommand();
		}
		return {
			kind: "standard",
			templateId: base.templateId,
			...(base.templateRevision === undefined
				? {}
				: { templateRevision: base.templateRevision as string }),
		};
	}
	if (base.kind === "custom" && base.manifest !== undefined) {
		if (
			typeof base.manifest !== "string" ||
			base.manifest.length < 1 ||
			base.manifest.length > 262_144 ||
			base.interactionMode !== "self-managed" ||
			base.identityResponsibility !== "self-managed" ||
			Object.keys(base).length !==
				(base.workspaceSnapshots === undefined ? 4 : 5)
		)
			invalidCommand();
		return {
			kind: "custom",
			manifest: base.manifest,
			interactionMode: "self-managed",
			identityResponsibility: "self-managed",
			...(base.workspaceSnapshots === undefined
				? {}
				: {
						workspaceSnapshots: parseWorkspaceSnapshots(
							base.workspaceSnapshots,
						),
					}),
		};
	}
	if (
		base.kind !== "custom" ||
		!isText(base.imageReference, 4096) ||
		(base.interactionMode !== "self-managed" &&
			base.interactionMode !== "platform-adapter")
	) {
		invalidCommand();
	}
	if (base.interactionMode === "self-managed") {
		if (
			(base.identityResponsibility !== "self-managed" &&
				base.identityResponsibility !== "platform-managed") ||
			Object.keys(base).length !==
				(base.workspaceSnapshots === undefined ? 4 : 5)
		) {
			invalidCommand();
		}
		return {
			kind: "custom",
			imageReference: base.imageReference,
			interactionMode: "self-managed",
			identityResponsibility: base.identityResponsibility,
			...(base.workspaceSnapshots === undefined
				? {}
				: {
						workspaceSnapshots: parseWorkspaceSnapshots(
							base.workspaceSnapshots,
						),
					}),
		};
	}
	if (
		Object.keys(base).length !== (base.workspaceSnapshots === undefined ? 3 : 4)
	)
		invalidCommand();
	return {
		kind: "custom",
		imageReference: base.imageReference,
		interactionMode: "platform-adapter",
		...(base.workspaceSnapshots === undefined
			? {}
			: {
					workspaceSnapshots: parseWorkspaceSnapshots(base.workspaceSnapshots),
				}),
	};
}

function parsePolicyKeys(input: unknown): string[] {
	const keys = denseArray(input, maxEnvironmentEntries).map((key) => {
		if (
			typeof key !== "string" ||
			!environmentNamePattern.test(key) ||
			key.startsWith("AGENT_INFRA_")
		) {
			invalidCommand();
		}
		return key;
	});
	if (new Set(keys).size !== keys.length) invalidCommand();
	return keys.toSorted();
}

export function parseAdmittedSource(
	input: unknown,
): AgentConfigurationSourceV1 {
	const base = exactObject(
		input,
		["kind", "imageDigest", "admissionRevision", "connectionEnabled"],
		[
			"templateId",
			"allowedEnvironmentKeys",
			"allowedSecretKeys",
			"platformManagedKeys",
			"manifest",
			"interactionMode",
			"identityResponsibility",
			"workspaceSnapshots",
		],
	);
	if (
		!isText(base.imageDigest, 128) ||
		!imageDigestPattern.test(base.imageDigest) ||
		!isText(base.admissionRevision, idMaxBytes) ||
		typeof base.connectionEnabled !== "boolean"
	) {
		invalidCommand();
	}
	if (base.kind === "custom" && base.manifest !== undefined) {
		if (
			typeof base.manifest !== "string" ||
			base.manifest.length < 1 ||
			base.manifest.length > 262_144 ||
			base.interactionMode !== "self-managed" ||
			base.identityResponsibility !== "self-managed" ||
			base.connectionEnabled !== false ||
			Object.keys(base).length !==
				(base.workspaceSnapshots === undefined ? 7 : 8)
		)
			invalidCommand();
		return {
			kind: "custom",
			imageDigest: base.imageDigest,
			admissionRevision: base.admissionRevision,
			interactionMode: "self-managed",
			identityResponsibility: "self-managed",
			connectionEnabled: false,
			manifest: base.manifest,
			...(base.workspaceSnapshots === undefined
				? {}
				: {
						workspaceSnapshots: parseWorkspaceSnapshots(
							base.workspaceSnapshots,
						),
					}),
		};
	}
	if (base.kind === "standard") {
		if (
			!isText(base.templateId, idMaxBytes) ||
			base.workspaceSnapshots !== undefined ||
			Object.keys(base).length !== 8
		) {
			invalidCommand();
		}
		return {
			kind: "standard",
			templateId: base.templateId,
			imageDigest: base.imageDigest,
			admissionRevision: base.admissionRevision,
			allowedEnvironmentKeys: parsePolicyKeys(base.allowedEnvironmentKeys),
			allowedSecretKeys: parsePolicyKeys(base.allowedSecretKeys),
			platformManagedKeys: parsePolicyKeys(base.platformManagedKeys),
			connectionEnabled: base.connectionEnabled,
		};
	}
	if (
		base.kind !== "custom" ||
		(base.interactionMode !== "self-managed" &&
			base.interactionMode !== "platform-adapter")
	) {
		invalidCommand();
	}
	if (base.interactionMode === "self-managed") {
		if (
			(base.identityResponsibility !== "self-managed" &&
				base.identityResponsibility !== "platform-managed") ||
			Object.keys(base).length !==
				(base.workspaceSnapshots === undefined ? 6 : 7)
		) {
			invalidCommand();
		}
		return {
			kind: "custom",
			imageDigest: base.imageDigest,
			admissionRevision: base.admissionRevision,
			interactionMode: "self-managed",
			identityResponsibility: base.identityResponsibility,
			connectionEnabled: base.connectionEnabled,
			...(base.workspaceSnapshots === undefined
				? {}
				: {
						workspaceSnapshots: parseWorkspaceSnapshots(
							base.workspaceSnapshots,
						),
					}),
		};
	}
	if (
		Object.keys(base).length !== (base.workspaceSnapshots === undefined ? 5 : 6)
	)
		invalidCommand();
	return {
		kind: "custom",
		imageDigest: base.imageDigest,
		admissionRevision: base.admissionRevision,
		interactionMode: "platform-adapter",
		connectionEnabled: base.connectionEnabled,
		...(base.workspaceSnapshots === undefined
			? {}
			: {
					workspaceSnapshots: parseWorkspaceSnapshots(base.workspaceSnapshots),
				}),
	};
}

export function parseEnvironment(
	input: unknown,
): { name: string; value: string }[] {
	const entries = denseArray(input, maxEnvironmentEntries);
	const names = new Set<string>();
	const parsed = entries.map((entry) => {
		const values = exactObject(entry, ["name", "value"]);
		if (
			typeof values.name !== "string" ||
			!environmentNamePattern.test(values.name) ||
			values.name.startsWith("AGENT_INFRA_") ||
			typeof values.value !== "string" ||
			values.value.includes("\0") ||
			!String.prototype.isWellFormed.call(values.value) ||
			Buffer.byteLength(values.value, "utf8") > valueMaxBytes ||
			names.has(values.name)
		) {
			invalidCommand();
		}
		names.add(values.name);
		return { name: values.name, value: values.value };
	});
	return parsed.toSorted((left, right) => compareText(left.name, right.name));
}

function parseSecretReplacements(
	input: unknown,
): AgentConfigurationSecretReplacementInputV1[] {
	const entries = denseArray(input, maxSecretReplacements);
	const names = new Set<string>();
	return entries
		.map((entry) => {
			const values = exactObject(entry, ["name", "replace"]);
			if (
				typeof values.name !== "string" ||
				!environmentNamePattern.test(values.name) ||
				values.name.startsWith("AGENT_INFRA_") ||
				values.replace !== true ||
				names.has(values.name)
			) {
				invalidCommand();
			}
			names.add(values.name);
			return { name: values.name, replace: true as const };
		})
		.toSorted((left, right) => compareText(left.name, right.name));
}

export function canonicalActions(input: unknown): AgentConfigurationActionV1[] {
	const entries = denseArray(input, maxActions);
	const seen = new Set<string>();
	return entries
		.map((entry) => {
			const values = exactObject(entry, [
				"providerId",
				"actionId",
				"actionVersion",
			]);
			if (
				!isText(values.providerId, idMaxBytes) ||
				!isText(values.actionId, idMaxBytes) ||
				!isText(values.actionVersion, idMaxBytes)
			) {
				invalidCommand();
			}
			const key = `${values.providerId}\0${values.actionId}\0${values.actionVersion}`;
			if (seen.has(key)) invalidCommand();
			seen.add(key);
			return {
				providerId: values.providerId,
				actionId: values.actionId,
				actionVersion: values.actionVersion,
			};
		})
		.toSorted((left, right) =>
			compareText(
				`${left.providerId}\0${left.actionId}\0${left.actionVersion}`,
				`${right.providerId}\0${right.actionId}\0${right.actionVersion}`,
			),
		);
}

function parseChannelChanges(
	input: unknown,
): AgentConfigurationChannelChangeV1[] {
	const entries = denseArray(input, maxChannelChanges);
	const kinds = new Set<AgentConfigurationChannelKindV1>();
	return entries
		.map((entry) => {
			const base = exactObject(
				entry,
				["kind", "enabled"],
				["bindingReference"],
			);
			if (
				(base.kind !== "wecom_bot" && base.kind !== "wecom_app") ||
				(base.enabled !== true && base.enabled !== false) ||
				kinds.has(base.kind)
			) {
				invalidCommand();
			}
			const kind = base.kind as AgentConfigurationChannelKindV1;
			kinds.add(kind);
			if (base.enabled === true) {
				if (!isText(base.bindingReference, idMaxBytes)) invalidCommand();
				return {
					kind,
					enabled: true as const,
					bindingReference: base.bindingReference,
				};
			}
			if (Object.hasOwn(base, "bindingReference")) invalidCommand();
			return { kind, enabled: false as const };
		})
		.toSorted((left, right) => compareText(left.kind, right.kind));
}

export function canonicalChannelBindings(
	input: unknown,
): AgentConfigurationRecordV2["channels"] {
	const entries = denseArray(input, maxChannelChanges);
	const kinds = new Set<AgentConfigurationChannelKindV1>();
	return entries
		.map((entry) => {
			const values = exactObject(entry, ["kind", "bindingReference"]);
			if (
				(values.kind !== "wecom_bot" && values.kind !== "wecom_app") ||
				!isText(values.bindingReference, idMaxBytes) ||
				kinds.has(values.kind)
			) {
				invalidCommand();
			}
			const kind = values.kind as AgentConfigurationChannelKindV1;
			kinds.add(kind);
			return {
				kind,
				bindingReference: values.bindingReference,
			};
		})
		.toSorted((left, right) => compareText(left.kind, right.kind));
}

export function parseOwnerIds(input: unknown): string[] {
	return denseArray(input, maxAccessTargets)
		.map((ownerId) => {
			if (!isText(ownerId, idMaxBytes)) invalidCommand();
			return ownerId;
		})
		.toSorted();
}

export function accessTargetKey(
	target: AgentConfigurationAccessTargetV1,
): string {
	return target.kind === "user"
		? `user:${target.userId}`
		: target.kind === "organization"
			? `organization:${target.organizationId}`
			: `application:${target.applicationId}`;
}

function parseAccessTargets(
	input: unknown,
	allowApplications: boolean,
): AgentConfigurationAccessTargetV1[] {
	return denseArray(input, maxAccessTargets)
		.map((targetInput): AgentConfigurationAccessTargetV1 => {
			const target = exactObject(
				targetInput,
				["kind"],
				["userId", "organizationId", "applicationId"],
			);
			const [field, ...extra] = Object.keys(target).filter(
				(key) => key !== "kind",
			);
			const id = field === undefined ? undefined : target[field];
			if (extra.length > 0 || !isText(id, idMaxBytes)) invalidCommand();
			if (target.kind === "user" && field === "userId")
				return { kind: "user", userId: id };
			if (target.kind === "organization" && field === "organizationId")
				return { kind: "organization", organizationId: id };
			if (
				allowApplications &&
				target.kind === "application" &&
				field === "applicationId"
			)
				return { kind: "application", applicationId: id };
			return invalidCommand();
		})
		.toSorted((left, right) =>
			compareText(accessTargetKey(left), accessTargetKey(right)),
		);
}

/**
 * Current command versions carry only user and organization entries; an
 * application entry is rejected here and existing ones are kept by the policy.
 */
export function parseAvailability(
	input: unknown,
): AgentConfigurationAccessTargetV1[] {
	return parseAccessTargets(input, false);
}

/**
 * Application IDs of one scope (unique, canonical order) and the management
 * revision they were read at (Spec §9.2.2).
 */
export function parseApplicationAvailability(input: unknown): {
	expectedManagementRevision: number;
	applicationIds: string[];
} {
	const values = exactObject(input, [
		"expectedManagementRevision",
		"applicationIds",
	]);
	if (
		!Number.isSafeInteger(values.expectedManagementRevision) ||
		(values.expectedManagementRevision as number) < 0
	)
		invalidCommand();
	const ids = denseArray(values.applicationIds, maxAccessTargets).map((id) => {
		if (!isText(id, idMaxBytes)) invalidCommand();
		return id;
	});
	const applicationIds = ids.toSorted(compareText);
	if (new Set(applicationIds).size !== applicationIds.length) invalidCommand();
	return {
		expectedManagementRevision: values.expectedManagementRevision as number,
		applicationIds,
	};
}

/** The persisted or planned scope: users, organizations and applications. */
export function parseAvailabilityScope(
	input: unknown,
): AgentConfigurationAccessTargetV1[] {
	return parseAccessTargets(input, true);
}

export function parseAgentConfigurationChangesV1(
	input: unknown,
): UpdateAgentConfigurationCommandV2["changes"] {
	const changes = exactObject(
		input,
		[],
		[
			"coOwnerIds",
			"availability",
			"applicationAvailability",
			"source",
			"modelConfiguration",
			"environment",
			"secrets",
			"channels",
		],
	);
	return {
		...(Object.hasOwn(changes, "coOwnerIds")
			? { coOwnerIds: parseOwnerIds(changes.coOwnerIds) }
			: {}),
		...(Object.hasOwn(changes, "availability")
			? { availability: parseAvailability(changes.availability) }
			: {}),
		...(Object.hasOwn(changes, "applicationAvailability")
			? {
					applicationAvailability: parseApplicationAvailability(
						changes.applicationAvailability,
					),
				}
			: {}),
		...(Object.hasOwn(changes, "source")
			? { source: parseSourceSelection(changes.source) }
			: {}),
		...(Object.hasOwn(changes, "modelConfiguration")
			? {
					modelConfiguration: parseModelConfiguration(
						changes.modelConfiguration,
					),
				}
			: {}),
		...(Object.hasOwn(changes, "environment")
			? { environment: parseEnvironment(changes.environment) }
			: {}),
		...(Object.hasOwn(changes, "secrets")
			? { secrets: parseSecretReplacements(changes.secrets) }
			: {}),
		...(Object.hasOwn(changes, "channels")
			? { channels: parseChannelChanges(changes.channels) }
			: {}),
	};
}

/** Historical validation only; never use the result for a new mutation. */
export function parseLegacyAgentConfigurationChangesV1(
	input: unknown,
): LegacyUpdateAgentConfigurationCommandV1["changes"] {
	const values = exactObject(
		input,
		[],
		[
			"coOwnerIds",
			"availability",
			"source",
			"modelConfiguration",
			"environment",
			"secrets",
			"actions",
			"channels",
		],
	);
	const { actions, ...currentFields } = values;
	return {
		...parseAgentConfigurationChangesV1(currentFields),
		...(Object.hasOwn(values, "actions")
			? { actions: canonicalActions(actions) }
			: {}),
	};
}

export function parseLegacyUpdateCommand(
	input: unknown,
): LegacyUpdateAgentConfigurationCommandV1 {
	const values = exactObject(input, [
		"schemaVersion",
		"agentId",
		"idempotencyKey",
		"requestId",
		"traceId",
		"changes",
	]);
	if (values.schemaVersion !== 1) invalidCommand();
	const changes = parseLegacyAgentConfigurationChangesV1(values.changes);
	const { actions: _historicalActions, ...currentChanges } = changes;
	const current = parseCommand({
		...values,
		schemaVersion: 2,
		changes: currentChanges,
	});
	return { ...current, schemaVersion: 1, changes };
}

export function validateLegacyInitialActionsV1(input: unknown): void {
	canonicalActions(input);
}

export function parseCommand(
	command: unknown,
): UpdateAgentConfigurationCommandV2 {
	const values = exactObject(command, [
		"schemaVersion",
		"agentId",
		"idempotencyKey",
		"requestId",
		"traceId",
		"changes",
	]);
	if (
		values.schemaVersion !== 2 ||
		!isText(values.agentId, idMaxBytes) ||
		!isText(values.idempotencyKey, 128) ||
		!/^[A-Za-z0-9._~-]{1,128}$/.test(values.idempotencyKey) ||
		!isText(values.requestId, idMaxBytes) ||
		!isText(values.traceId, idMaxBytes)
	) {
		invalidCommand();
	}
	return {
		schemaVersion: 2,
		agentId: values.agentId,
		idempotencyKey: values.idempotencyKey,
		requestId: values.requestId,
		traceId: values.traceId,
		changes: parseAgentConfigurationChangesV1(values.changes),
	};
}

export function parseKeylessUpdateCommand(
	input: unknown,
): UpdateAgentConfigurationCommandV3 {
	const values = exactObject(input, [
		"schemaVersion",
		"agentId",
		"idempotencyKey",
		"requestId",
		"traceId",
		"changes",
		"defaultRelayKey",
		"expectedConfigurationRevision",
		"expectedKeyVersion",
	]);
	if (
		values.schemaVersion !== 3 ||
		!Number.isSafeInteger(values.expectedConfigurationRevision) ||
		(values.expectedConfigurationRevision as number) < 1 ||
		(values.expectedKeyVersion !== null &&
			(!Number.isSafeInteger(values.expectedKeyVersion) ||
				(values.expectedKeyVersion as number) < 1)) ||
		typeof values.defaultRelayKey !== "string" ||
		!/^[\x21-\x7e]{16,8192}$/.test(values.defaultRelayKey)
	)
		invalidCommand();
	const changes = exactObject(
		values.changes,
		["modelConfiguration"],
		[
			"coOwnerIds",
			"availability",
			"source",
			"environment",
			"secrets",
			"channels",
		],
	);
	const { modelConfiguration, ...commonChanges } = changes;
	// Reuse the legacy common-field parser without synthesizing model credentials.
	const common = parseCommand({
		schemaVersion: 2,
		agentId: values.agentId,
		idempotencyKey: values.idempotencyKey,
		requestId: values.requestId,
		traceId: values.traceId,
		changes: commonChanges,
	});
	return {
		...common,
		schemaVersion: 3,
		expectedConfigurationRevision:
			values.expectedConfigurationRevision as number,
		expectedKeyVersion: values.expectedKeyVersion as number | null,
		defaultRelayKey: values.defaultRelayKey,
		changes: {
			...common.changes,
			modelConfiguration: parseModelConfigurationVersion(
				modelConfiguration,
				true,
			) as AgentConfigurationModelInputV2,
		},
	};
}

export function parseSavedKeyUpdateCommand(
	input: unknown,
): UpdateAgentConfigurationCommandV4 {
	const values = exactObject(input, [
		"schemaVersion",
		"agentId",
		"idempotencyKey",
		"requestId",
		"traceId",
		"changes",
		"expectedConfigurationRevision",
		"expectedKeyVersion",
	]);
	if (
		values.schemaVersion !== 4 ||
		!Number.isSafeInteger(values.expectedConfigurationRevision) ||
		(values.expectedConfigurationRevision as number) < 1 ||
		!Number.isSafeInteger(values.expectedKeyVersion) ||
		(values.expectedKeyVersion as number) < 1
	)
		invalidCommand();
	const changes = exactObject(
		values.changes,
		["modelConfiguration"],
		[
			"coOwnerIds",
			"availability",
			"source",
			"environment",
			"secrets",
			"channels",
		],
	);
	const { modelConfiguration, ...commonChanges } = changes;
	const common = parseCommand({
		schemaVersion: 2,
		agentId: values.agentId,
		idempotencyKey: values.idempotencyKey,
		requestId: values.requestId,
		traceId: values.traceId,
		changes: commonChanges,
	});
	return {
		...common,
		schemaVersion: 4,
		expectedConfigurationRevision:
			values.expectedConfigurationRevision as number,
		expectedKeyVersion: values.expectedKeyVersion as number,
		changes: {
			...common.changes,
			modelConfiguration: parseModelConfigurationVersion(
				modelConfiguration,
				true,
			) as AgentConfigurationModelInputV2,
		},
	};
}

export function parseUpgradeCustomImageCommand(
	command: unknown,
): UpgradeCustomAgentImageCommandV1 {
	const values = exactObject(command, [
		"schemaVersion",
		"agentId",
		"imageReference",
		"idempotencyKey",
		"requestId",
		"traceId",
	]);
	if (
		values.schemaVersion !== 1 ||
		!isText(values.agentId, idMaxBytes) ||
		!isText(values.imageReference, 4096) ||
		!isText(values.idempotencyKey, 128) ||
		!/^[A-Za-z0-9._~-]{1,128}$/.test(values.idempotencyKey) ||
		!isText(values.requestId, idMaxBytes) ||
		!isText(values.traceId, idMaxBytes)
	) {
		invalidCommand();
	}
	return {
		schemaVersion: 1,
		agentId: values.agentId,
		imageReference: values.imageReference,
		idempotencyKey: values.idempotencyKey,
		requestId: values.requestId,
		traceId: values.traceId,
	};
}

export function parseUpgradeCustomManifestCommand(
	command: unknown,
): UpgradeCustomAgentManifestCommandV1 {
	const values = exactObject(command, [
		"schemaVersion",
		"agentId",
		"manifest",
		"idempotencyKey",
		"requestId",
		"traceId",
	]);
	if (
		values.schemaVersion !== 1 ||
		!isText(values.agentId, idMaxBytes) ||
		typeof values.manifest !== "string" ||
		values.manifest.length < 1 ||
		values.manifest.length > 262_144 ||
		!isText(values.idempotencyKey, 128) ||
		!/^[A-Za-z0-9._~-]{1,128}$/.test(values.idempotencyKey) ||
		!isText(values.requestId, idMaxBytes) ||
		!isText(values.traceId, idMaxBytes)
	) {
		invalidCommand();
	}
	return {
		schemaVersion: 1,
		agentId: values.agentId,
		manifest: values.manifest,
		idempotencyKey: values.idempotencyKey,
		requestId: values.requestId,
		traceId: values.traceId,
	};
}

export function parseStandardTemplateReleaseTargetV1(
	input: unknown,
): StandardTemplateReleaseTargetV1 {
	const value = exactObject(input, [
		"schemaVersion",
		"releaseId",
		"agentId",
		"templateId",
		"expectedConfigurationRevision",
		"expectedImageDigest",
		"targetImageDigest",
	]);
	if (
		value.schemaVersion !== 1 ||
		!isText(value.releaseId, 128) ||
		!/^[A-Za-z0-9._~-]+$/.test(value.releaseId) ||
		!isText(value.agentId, idMaxBytes) ||
		!isText(value.templateId, idMaxBytes) ||
		typeof value.expectedConfigurationRevision !== "number" ||
		!Number.isSafeInteger(value.expectedConfigurationRevision) ||
		value.expectedConfigurationRevision < 1 ||
		typeof value.expectedImageDigest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/.test(value.expectedImageDigest) ||
		typeof value.targetImageDigest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/.test(value.targetImageDigest) ||
		value.expectedImageDigest === value.targetImageDigest
	)
		invalidCommand();
	return {
		schemaVersion: 1,
		releaseId: value.releaseId,
		agentId: value.agentId,
		templateId: value.templateId,
		expectedConfigurationRevision: value.expectedConfigurationRevision,
		expectedImageDigest: value.expectedImageDigest,
		targetImageDigest: value.targetImageDigest,
	};
}

export function parseReleaseStandardTemplateCommand(
	input: unknown,
): ReleaseStandardTemplateCommandV1 {
	const value = exactObject(input, [
		"schemaVersion",
		"target",
		"idempotencyKey",
		"requestId",
		"traceId",
	]);
	if (
		value.schemaVersion !== 1 ||
		!isText(value.idempotencyKey, 128) ||
		!/^[A-Za-z0-9._~-]{1,128}$/.test(value.idempotencyKey) ||
		!isText(value.requestId, idMaxBytes) ||
		!isText(value.traceId, idMaxBytes)
	)
		invalidCommand();
	return {
		schemaVersion: 1,
		target: parseStandardTemplateReleaseTargetV1(value.target),
		idempotencyKey: value.idempotencyKey,
		requestId: value.requestId,
		traceId: value.traceId,
	};
}

export function parseInitialCommand(
	command: unknown,
): InitialAgentConfigurationCommand {
	const values = exactObject(
		command,
		[
			"schemaVersion",
			"agentId",
			"requestId",
			"traceId",
			"coOwnerIds",
			"availability",
			"source",
			"environment",
			"secrets",
			"channels",
		],
		["modelConfiguration"],
	);
	if (
		(values.schemaVersion !== 2 && values.schemaVersion !== 3) ||
		!isText(values.agentId, idMaxBytes) ||
		!isText(values.requestId, idMaxBytes) ||
		!isText(values.traceId, idMaxBytes)
	) {
		invalidCommand();
	}
	const coOwnerIds = parseOwnerIds(values.coOwnerIds);
	const availability = parseAvailability(values.availability);
	if (
		new Set(coOwnerIds).size !== coOwnerIds.length ||
		new Set(availability.map(accessTargetKey)).size !== availability.length
	) {
		invalidCommand();
	}
	const common = {
		agentId: values.agentId,
		requestId: values.requestId,
		traceId: values.traceId,
		coOwnerIds,
		availability,
		environment: parseEnvironment(values.environment),
		secrets: parseSecretReplacements(values.secrets),
		channels: parseChannelChanges(values.channels),
	};
	const source = parseSourceSelection(values.source);
	if (values.schemaVersion === 3) {
		if (source.kind !== "standard") invalidCommand();
		return {
			...common,
			schemaVersion: 3,
			source,
			modelConfiguration: parseModelConfigurationVersion(
				values.modelConfiguration,
				true,
			),
		};
	}
	return {
		...common,
		schemaVersion: 2,
		source,
		...(Object.hasOwn(values, "modelConfiguration")
			? {
					modelConfiguration: parseModelConfiguration(
						values.modelConfiguration,
					),
				}
			: {}),
	};
}

export function parseActorContext(
	actorContext: unknown,
): AgentConfigurationActorContextV1 {
	const values = exactObject(
		actorContext,
		["schemaVersion", "actorId", "rawRequestDigest"],
		["identityRevision"],
	);
	const identityRevision = values.identityRevision;
	if (
		values.schemaVersion !== 1 ||
		!isText(values.actorId, idMaxBytes) ||
		typeof values.rawRequestDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(values.rawRequestDigest) ||
		(Object.hasOwn(values, "identityRevision") &&
			!isText(identityRevision, idMaxBytes))
	) {
		invalidCommand();
	}
	return {
		schemaVersion: 1,
		actorId: values.actorId,
		rawRequestDigest: values.rawRequestDigest,
		...(typeof identityRevision === "string" ? { identityRevision } : {}),
	};
}
