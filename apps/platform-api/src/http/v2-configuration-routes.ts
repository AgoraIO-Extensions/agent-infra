import { types } from "node:util";

import {
	AgentAvailabilityProjectionV1Schema,
	AgentConfigurationUpdateRequestV2Schema,
	AgentConfigurationUpdateRequestV4Schema,
	AgentConfigurationUpdateRequestV5Schema,
	AgentProjectionV1Schema,
	AgentProjectionV2Schema,
} from "@agent-infra/contracts/pilot";
import {
	type RuntimeSavedKeyCandidatesRequestV1,
	RuntimeSavedKeyCandidatesRequestV1Schema,
	RuntimeSavedKeyCandidatesResponseV1Schema,
} from "@agent-infra/contracts/runtime";
import { standardTemplateReasoningLevelsV1 } from "@agent-infra/model-catalog";
import type {
	AgentConfigurationRecord,
	AgentConfigurationUseCaseV1,
	PendingSecretRecordAttachmentResolverV1,
} from "@agent-infra/platform-core";
import type {
	AgentConfigurationAuthorityQueryInputV1,
	AgentConfigurationAuthorityQueryResultV1,
	AgentConfigurationQueryInputV1,
	AgentConfigurationQueryResultV1,
} from "@agent-infra/platform-store";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { parsePendingSecretRecordAttachmentResolverV1 } from "../secret-preparation.js";
import {
	HttpProtocolError,
	parseIdempotencyKey,
	parseJson,
	requestMetadata,
} from "./common.js";
import { mapCoreError } from "./core-errors.js";
import { parseDefaultRelayKeyReplacement } from "./default-relay-key-replacement.js";
import {
	type IdentityAdapter,
	type IdentityContext,
	resolveIdentity,
} from "./identity.js";

export interface ConfigurationRoutesDependencies {
	readonly identity: IdentityAdapter;
	readonly configuration: Pick<AgentConfigurationUseCaseV1, "update">;
	readonly configurationQuery: {
		read(
			input: AgentConfigurationQueryInputV1,
		): Promise<AgentConfigurationQueryResultV1>;
		/** Owner-only management state: the whole availability scope and its revision. */
		readVersionedAuthority?: (
			input: AgentConfigurationAuthorityQueryInputV1,
		) => Promise<
			AgentConfigurationAuthorityQueryResultV1<AgentConfigurationRecord>
		>;
	};
	readonly readAgentProjection: (input: {
		readonly agentId: string;
		readonly identity: IdentityContext;
		readonly requestId: string;
		readonly traceId: string;
	}) => Promise<unknown | null>;
	readonly readAgentProjectionV2?: ConfigurationRoutesDependencies["readAgentProjection"];
	readonly prepareSecretReplacements: (input: {
		readonly agentId: string;
		readonly configurationRevision: number;
		readonly identityAuthorizationRevision: string;
		readonly identity: IdentityContext;
		readonly secrets: readonly {
			readonly name: string;
			readonly value: string;
		}[];
		readonly modelCredentials: readonly {
			readonly optionId: string;
			readonly credentialValue: string;
		}[];
		readonly requestId: string;
		readonly traceId: string;
	}) => Promise<{
		readonly secrets: readonly {
			readonly name: string;
			readonly replace: true;
		}[];
		readonly modelCredentialOptionIds: readonly string[];
		readonly attachment?: PendingSecretRecordAttachmentResolverV1;
	}>;
	readonly savedKeyCandidates?: {
		read(
			request: RuntimeSavedKeyCandidatesRequestV1,
			signal?: AbortSignal,
		): Promise<unknown>;
	};
}

const updateConfigurationRequestSchema = z.union([
	AgentConfigurationUpdateRequestV2Schema,
	AgentConfigurationUpdateRequestV4Schema,
	AgentConfigurationUpdateRequestV5Schema,
]);

type ConfigurationUpdateBody =
	| ReturnType<typeof AgentConfigurationUpdateRequestV2Schema.parse>
	| ReturnType<typeof AgentConfigurationUpdateRequestV5Schema.parse>;

/**
 * V2/V4 availability only replaces people entries; V5 carries the whole scope,
 * so its application entries become the application part (Spec §9.2.2).
 */
function availabilityChanges(input: ConfigurationUpdateBody) {
	if (input.availability === undefined) return {};
	const people = input.availability.flatMap((target) =>
		target.kind === "application" ? [] : [target],
	);
	return input.schemaVersion === 5
		? {
				availability: people,
				applicationAvailability: {
					expectedManagementRevision: input.expectedManagementRevision,
					applicationIds: input.availability.flatMap((target) =>
						target.kind === "application" ? [target.applicationId] : [],
					),
				},
			}
		: { availability: people };
}

function configurationChanges(
	input: ConfigurationUpdateBody,
	preparedModelCredentialOptionIds: ReadonlySet<string>,
) {
	return {
		...(input.source === undefined ? {} : { source: input.source }),
		...(input.coOwnerIds === undefined ? {} : { coOwnerIds: input.coOwnerIds }),
		...availabilityChanges(input),
		...(input.modelConfiguration === undefined
			? {}
			: {
					modelConfiguration: {
						...input.modelConfiguration,
						options: input.modelConfiguration.options.map(
							({ credentialValue: _credentialValue, ...option }) => ({
								...option,
								replaceCredential: preparedModelCredentialOptionIds.has(
									option.optionId,
								),
							}),
						),
					},
				}),
		...(input.environment === undefined
			? {}
			: { environment: input.environment }),
		...(input.channels === undefined ? {} : { channels: input.channels }),
		...(input.secrets === undefined
			? {}
			: {
					secrets: input.secrets.map(({ name }) => ({
						name,
						replace: true as const,
					})),
				}),
	};
}

function snapshotArray(input: unknown): unknown[] {
	if (
		!Array.isArray(input) ||
		types.isProxy(input) ||
		Object.getPrototypeOf(input) !== Array.prototype ||
		input.length > 4096 ||
		Reflect.ownKeys(input).length !== input.length + 1
	) {
		throw new Error();
	}
	const snapshot: unknown[] = [];
	for (let index = 0; index < input.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
		if (
			descriptor?.enumerable !== true ||
			!Object.hasOwn(descriptor, "value") ||
			Object.hasOwn(descriptor, "get") ||
			Object.hasOwn(descriptor, "set")
		) {
			throw new Error();
		}
		snapshot.push(descriptor.value);
	}
	return snapshot;
}

function validatePreparedSecrets(
	input: ConfigurationUpdateBody,
	prepared: Awaited<
		ReturnType<ConfigurationRoutesDependencies["prepareSecretReplacements"]>
	>,
	traceId: string,
): {
	readonly modelCredentialOptionIds: ReadonlySet<string>;
	readonly attachment?: PendingSecretRecordAttachmentResolverV1;
} {
	try {
		const requestedSecrets = (input.secrets ?? [])
			.map(({ name }) => name)
			.toSorted();
		const preparedSecrets = snapshotArray(prepared.secrets)
			.map((secret) => {
				if (!secret || typeof secret !== "object" || Array.isArray(secret)) {
					throw new Error();
				}
				const { name, replace } = secret as {
					name?: unknown;
					replace?: unknown;
				};
				if (typeof name !== "string" || replace !== true) throw new Error();
				return name;
			})
			.toSorted();
		const requestedModels = (input.modelConfiguration?.options ?? [])
			.filter(({ credentialValue }) => credentialValue !== undefined)
			.map(({ optionId }) => optionId)
			.toSorted();
		const preparedModels = snapshotArray(prepared.modelCredentialOptionIds);
		if (
			new Set(preparedSecrets).size !== preparedSecrets.length ||
			new Set(preparedModels).size !== preparedModels.length ||
			preparedModels.some((optionId) => typeof optionId !== "string") ||
			JSON.stringify(requestedSecrets) !== JSON.stringify(preparedSecrets) ||
			JSON.stringify(requestedModels) !==
				JSON.stringify(preparedModels.toSorted())
		) {
			throw new Error();
		}
		const attachment =
			prepared.attachment === undefined
				? undefined
				: parsePendingSecretRecordAttachmentResolverV1(prepared.attachment);
		if (
			(requestedSecrets.length > 0 || requestedModels.length > 0) &&
			attachment === undefined
		) {
			throw new Error();
		}
		return {
			modelCredentialOptionIds: new Set(preparedModels as string[]),
			...(attachment === undefined ? {} : { attachment }),
		};
	} catch {
		throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", traceId);
	}
}

export function registerV2ConfigurationRoutes(
	app: Hono,
	dependencies: ConfigurationRoutesDependencies,
): void {
	const updateConfiguration = async (context: Context) => {
		const request = context.req.raw;
		const metadata = requestMetadata(request);
		const identity = await resolveIdentity(
			dependencies.identity,
			request,
			metadata.traceId,
		);
		const agentId = context.req.param("agentId");
		if (!agentId)
			throw new HttpProtocolError("INVALID_REQUEST", metadata.traceId);
		const idempotencyKey = parseIdempotencyKey(request, metadata.traceId);
		const { value: body, rawRequestDigest } = await parseJson(
			request,
			updateConfigurationRequestSchema,
			metadata.traceId,
		);
		const legacyBody = body as ConfigurationUpdateBody;
		// 带默认 Key 的更换模型请求：Key、版本与模型选择成套出现，走 V3 命令（#2421）。
		const keyReplacement = parseDefaultRelayKeyReplacement(
			body,
			metadata.traceId,
		);
		if (
			keyReplacement?.kind === "saved" &&
			!context.req.path.endsWith("/configuration/saved-model")
		)
			throw new HttpProtocolError("INVALID_REQUEST", metadata.traceId);
		if (keyReplacement?.kind === "saved") {
			if (!dependencies.savedKeyCandidates || !body.modelConfiguration)
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			let current: AgentConfigurationQueryResultV1;
			try {
				current = await dependencies.configurationQuery.read({
					agentId: agentId,
					actorId: identity.userId,
					organizationIds: identity.organizationIds,
					isAdministrator: identity.roles.includes("system_admin"),
					intent: "manage",
				});
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
			if (
				current.outcome !== "found" ||
				current.configuration.revision !==
					keyReplacement.expectedConfigurationRevision
			)
				throw new HttpProtocolError("CONFLICT", metadata.traceId);
			// ADR-0029：已保存的组合保留原档位；新增组合须在提供的档位内，并用已保存的 Key 真实验证。
			const savedOptions = current.configuration.modelOptions;
			const isSaved = (
				option: (typeof body.modelConfiguration.options)[number],
				level: string,
			) =>
				savedOptions.some(
					(item) =>
						item.endpointId === option.endpointId &&
						item.modelId === option.modelId &&
						item.reasoningLevels.includes(level),
				);
			const verify = body.modelConfiguration.options.flatMap((option) =>
				option.reasoningLevels
					.filter((level) => !isSaved(option, level))
					.map((reasoningLevel) => ({
						endpointId: option.endpointId,
						modelId: option.modelId,
						reasoningLevel,
					})),
			);
			// 新增组合只能使用平台固定档位；不为注定被拒的组合发起真实请求。
			if (
				verify.some(
					({ reasoningLevel }) =>
						!(standardTemplateReasoningLevelsV1 as readonly string[]).includes(
							reasoningLevel,
						),
				)
			)
				throw new HttpProtocolError("INVALID_REQUEST", metadata.traceId);
			let saved: ReturnType<
				typeof RuntimeSavedKeyCandidatesResponseV1Schema.parse
			>;
			try {
				saved = RuntimeSavedKeyCandidatesResponseV1Schema.parse(
					await dependencies.savedKeyCandidates.read(
						RuntimeSavedKeyCandidatesRequestV1Schema.parse({
							schemaVersion: 1,
							requestId: metadata.requestId,
							traceId: metadata.traceId,
							actorId: identity.userId,
							agentId: agentId,
							configurationRevision:
								keyReplacement.expectedConfigurationRevision,
							keyVersion: keyReplacement.expectedKeyVersion,
							...(verify.length ? { verify } : {}),
						}),
					),
				);
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
			if (
				saved.agentId !== agentId ||
				saved.configurationRevision !==
					keyReplacement.expectedConfigurationRevision ||
				saved.keyVersion !== keyReplacement.expectedKeyVersion ||
				body.modelConfiguration.options.some((option) => {
					const candidate = saved.candidates.find(
						(item) =>
							item.endpointId === option.endpointId &&
							item.modelId === option.modelId,
					);
					return (
						!candidate ||
						option.reasoningLevels.some(
							(level) =>
								!candidate.reasoningLevels.includes(level) &&
								!isSaved(option, level),
						)
					);
				})
			)
				throw new HttpProtocolError("INVALID_REQUEST", metadata.traceId);
			if (verify.length && saved.verification !== "verified") {
				const codes = {
					incompatible: "CODEX_MODEL_PROFILE_UNSUPPORTED",
					key_invalid: "RELAY_KEY_REJECTED",
					access_denied: "RELAY_ACCESS_DENIED",
					codex_client_required: "RELAY_CODEX_CLIENT_REQUIRED",
					unavailable: "DEPENDENCY_UNAVAILABLE",
				} as const;
				throw new HttpProtocolError(
					codes[saved.verification ?? "unavailable"],
					metadata.traceId,
				);
			}
		}
		let prepared: Awaited<
			ReturnType<ConfigurationRoutesDependencies["prepareSecretReplacements"]>
		> = { secrets: [], modelCredentialOptionIds: [] };
		const modelCredentials = (body.modelConfiguration?.options ?? []).flatMap(
			({ optionId, credentialValue }) =>
				credentialValue === undefined ? [] : [{ optionId, credentialValue }],
		);
		const hasSecretChanges =
			(body.secrets?.length ?? 0) > 0 || modelCredentials.length > 0;
		let authorization: AgentConfigurationQueryResultV1 | undefined;
		if (hasSecretChanges) {
			try {
				authorization = await dependencies.configurationQuery.read({
					agentId: agentId,
					actorId: identity.userId,
					organizationIds: identity.organizationIds,
					isAdministrator: identity.roles.includes("system_admin"),
					intent: "manage",
				});
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
			if (authorization.outcome !== "found") {
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", metadata.traceId);
			}
		}
		if (hasSecretChanges) {
			if (authorization?.outcome !== "found") {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
			try {
				prepared = await dependencies.prepareSecretReplacements({
					agentId: agentId,
					configurationRevision: authorization.configuration.revision,
					identityAuthorizationRevision: identity.authorizationRevision,
					identity,
					secrets: body.secrets ?? [],
					modelCredentials,
					requestId: metadata.requestId,
					traceId: metadata.traceId,
				});
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
		}
		const preparedSecrets = validatePreparedSecrets(
			legacyBody,
			prepared,
			metadata.traceId,
		);
		try {
			await dependencies.configuration.update(
				keyReplacement?.kind === "replace" && body.modelConfiguration
					? {
							schemaVersion: 3,
							agentId: agentId,
							idempotencyKey,
							requestId: metadata.requestId,
							traceId: metadata.traceId,
							defaultRelayKey: keyReplacement.defaultRelayKey,
							expectedConfigurationRevision:
								keyReplacement.expectedConfigurationRevision,
							expectedKeyVersion: keyReplacement.expectedKeyVersion,
							changes: {
								...configurationChanges(
									{ ...legacyBody, modelConfiguration: undefined },
									preparedSecrets.modelCredentialOptionIds,
								),
								// 无凭证的模型选择：Key 单独加密保存，不进入配置记录。
								modelConfiguration: {
									options: body.modelConfiguration.options.map(
										({ credentialValue: _credentialValue, ...option }) =>
											option,
									),
									defaultOptionId: body.modelConfiguration.defaultOptionId,
									defaultReasoningLevel:
										body.modelConfiguration.defaultReasoningLevel,
								},
							},
						}
					: keyReplacement?.kind === "saved" && body.modelConfiguration
						? {
								schemaVersion: 4,
								agentId: agentId,
								idempotencyKey,
								requestId: metadata.requestId,
								traceId: metadata.traceId,
								expectedConfigurationRevision:
									keyReplacement.expectedConfigurationRevision,
								expectedKeyVersion: keyReplacement.expectedKeyVersion,
								changes: {
									...configurationChanges(
										{ ...legacyBody, modelConfiguration: undefined },
										preparedSecrets.modelCredentialOptionIds,
									),
									modelConfiguration: {
										options: body.modelConfiguration.options.map(
											({ credentialValue: _credentialValue, ...option }) =>
												option,
										),
										defaultOptionId: body.modelConfiguration.defaultOptionId,
										defaultReasoningLevel:
											body.modelConfiguration.defaultReasoningLevel,
									},
								},
							}
						: {
								schemaVersion: 2,
								agentId: agentId,
								idempotencyKey,
								requestId: metadata.requestId,
								traceId: metadata.traceId,
								changes: configurationChanges(
									legacyBody,
									preparedSecrets.modelCredentialOptionIds,
								),
							},
				{
					schemaVersion: 1,
					actorId: identity.userId,
					rawRequestDigest,
					...(keyReplacement?.kind === "saved"
						? { identityRevision: identity.authorizationRevision }
						: {}),
				},
				preparedSecrets.attachment,
			);
		} catch (error) {
			throw mapCoreError(error, metadata.traceId);
		}
		let projection: unknown | null;
		try {
			projection = await (
				dependencies.readAgentProjectionV2 ?? dependencies.readAgentProjection
			)({
				agentId: agentId,
				identity,
				requestId: metadata.requestId,
				traceId: metadata.traceId,
			});
		} catch {
			throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
		}
		if (!projection) {
			throw new HttpProtocolError("RESOURCE_UNAVAILABLE", metadata.traceId);
		}
		if (dependencies.readAgentProjectionV2)
			return context.json(AgentProjectionV2Schema.parse(projection));
		const parsed = AgentProjectionV1Schema.safeParse(projection);
		if (!parsed.success) {
			throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
		}
		const { actions: _actions, ...configuration } = parsed.data.configuration;
		return context.json(
			AgentProjectionV2Schema.parse({
				...parsed.data,
				schemaVersion: 2,
				configuration,
			}),
		);
	};
	app.put("/api/v2/agents/:agentId/configuration", updateConfiguration);
	// Owner-only whole availability scope with application entries (Spec §9.2.2);
	// the V2 Agent projection keeps people entries only.
	app.get(
		"/api/v2/agents/:agentId/configuration/availability",
		async (context) => {
			const request = context.req.raw;
			const metadata = requestMetadata(request);
			context.header("Cache-Control", "no-store");
			const identity = await resolveIdentity(
				dependencies.identity,
				request,
				metadata.traceId,
			);
			const agentId = context.req.param("agentId");
			if (!agentId || new URL(request.url).search || request.body !== null)
				throw new HttpProtocolError("INVALID_REQUEST", metadata.traceId);
			const query = dependencies.configurationQuery;
			if (!query.readVersionedAuthority)
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			let result: AgentConfigurationAuthorityQueryResultV1<AgentConfigurationRecord>;
			try {
				// One read: the scope and the management revision a V5 save must match.
				result = await query.readVersionedAuthority({
					agentId,
					actorId: identity.userId,
					organizationIds: identity.organizationIds,
					isAdministrator: false,
				});
			} catch {
				throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
			}
			if (
				result.outcome !== "found" ||
				result.management.agentId !== agentId ||
				!result.management.ownerIds.includes(identity.userId)
			)
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", metadata.traceId);
			const key = (target: (typeof result.management.availability)[number]) =>
				target.kind === "user"
					? `user\0${target.userId}`
					: target.kind === "organization"
						? `organization\0${target.organizationId}`
						: `application\0${target.applicationId}`;
			return context.json(
				AgentAvailabilityProjectionV1Schema.parse({
					schemaVersion: 1,
					agentId,
					managementRevision: result.management.revision,
					availability: result.management.availability.toSorted(
						(left, right) =>
							key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0,
					),
				}),
			);
		},
	);
	app.put(
		"/api/v2/agents/:agentId/configuration/saved-model",
		updateConfiguration,
	);
}
