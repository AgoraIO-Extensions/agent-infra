import {
	AgentApplicationProjectionV1Schema,
	AgentApplicationProjectionV2Schema,
	AgentDetailProjectionV1Schema,
	AgentProjectionV1Schema,
	AgentProjectionV2Schema,
} from "@agent-infra/contracts/pilot";
import { recordHttpFailureContext } from "@agent-infra/observability/http";
import type {
	AgentManagementStateV1,
	CurrentTaskUserV1,
} from "@agent-infra/platform-core";
import type {
	AgentConfigurationProjectionV1,
	AgentManagementAgentProjectionV1,
	AgentManagementApplicationProjectionV1,
	PostgresAgentConfigurationQueryV1,
	PostgresAgentManagementQueryV1,
} from "@agent-infra/platform-store";
import { HttpProtocolError } from "./http/common.js";
import {
	describeBrowserOwners,
	hydrateBrowserUsers,
	type IdentityAdapter,
	type IdentityContext,
} from "./http/identity.js";

type ApplicationProjection = ReturnType<
	typeof AgentApplicationProjectionV1Schema.parse
>;
type AgentProjection = ReturnType<typeof AgentProjectionV1Schema.parse>;
type AgentProjectionV2 = ReturnType<typeof AgentProjectionV2Schema.parse>;
type AgentDetailProjection = ReturnType<
	typeof AgentDetailProjectionV1Schema.parse
>;

export type PresentPlatformAgent = (input: {
	readonly agentId: string;
	readonly configuration: AgentConfigurationProjectionV1;
	readonly management: AgentManagementStateV1;
	readonly managementView?: "presentation";
	/** Server-authenticated personal API reader; never a browser identity. */
	readonly apiUser?: CurrentTaskUserV1;
}) => Promise<{
	readonly source: AgentProjectionV2["source"];
	readonly resourceProfile: ApplicationProjection["resourceProfile"];
	readonly modelOptions: AgentProjection["configuration"]["modelOptions"];
	readonly channels: AgentProjection["configuration"]["channels"];
	readonly capabilities: AgentProjection["capabilities"];
	readonly interactionUrl: AgentProjection["interactionUrl"];
	/** 仅在该 Agent 有自动登记记录时出现（PRD §9.1）。 */
	readonly connectionAssociation?: AgentProjectionV2["connectionAssociation"];
}>;

interface ProjectionReaderDependencies {
	readonly identity: IdentityAdapter;
	readonly managementQuery: Pick<PostgresAgentManagementQueryV1, "getAgent">;
	readonly configurationQuery: Pick<PostgresAgentConfigurationQueryV1, "read">;
	readonly presentAgent: PresentPlatformAgent;
	/** True only when the authenticated native metadata reader is assembled. */
	readonly nativeMetadataAvailable?: boolean;
}

interface ProjectionMetadata {
	readonly identity: IdentityContext;
	readonly requestId: string;
	readonly traceId: string;
	/** Explicit per-request cache scope; never inferred from identity object reuse. */
	readonly requestScope?: object;
}

interface ApiProjectionMetadata {
	readonly apiUser: CurrentTaskUserV1;
	readonly requestId: string;
	readonly traceId: string;
	/** Explicit per-request cache scope; never inferred from identity object reuse. */
	readonly requestScope?: object;
}

function sourceMatches(
	configuration: AgentConfigurationProjectionV1,
	source: AgentProjectionV2["source"],
): boolean {
	if (configuration.source.kind !== source.kind) return false;
	if (configuration.source.kind === "standard") {
		return (
			source.kind === "standard" &&
			source.templateId === configuration.source.templateId
		);
	}

	if (source.kind !== "custom") return false;
	return (
		source.interactionMode === configuration.source.interactionMode &&
		(source.interactionMode !== "self-managed" ||
			source.identityResponsibility ===
				configuration.source.identityResponsibility)
	);
}

function legacySource(
	source: AgentProjectionV2["source"],
): AgentProjection["source"] {
	if (source.kind === "standard") return source;
	const { workspaceSnapshots: _snapshots, ...legacy } = source;
	return legacy;
}

export function createPlatformProjectionReaders(
	dependencies: ProjectionReaderDependencies,
) {
	// 同一个请求里同一组 Owner 只解析一次：列表接口对每个 Agent 都要展示 Owner，之前每一项都
	// 重新解析同一个 Owner（#2632）。记忆挂在路由为这个请求解析出的身份对象上（请求结束后不再被
	// 引用，随之释放），并且只在服务端为这个请求生成的 requestId 相同时复用：身份对象即使被复用，
	// 不同请求也从不共享结果，失败也不会跨请求复用（#2655）。
	const ownersByRequest = new WeakMap<
		object,
		Map<string, ReturnType<typeof hydrateBrowserUsers>>
	>();
	function owners(
		request: object,
		ownerIds: readonly string[],
		traceId: string,
	): ReturnType<typeof hydrateBrowserUsers> {
		let byOwners = ownersByRequest.get(request);
		if (!byOwners) {
			byOwners = new Map();
			ownersByRequest.set(request, byOwners);
		}
		const key = JSON.stringify(ownerIds);
		let hydrated = byOwners.get(key);
		if (!hydrated) {
			hydrated = hydrateBrowserUsers(dependencies.identity, ownerIds, traceId);
			byOwners.set(key, hydrated);
		}
		return hydrated;
	}

	async function projectAgentInternal(
		agent: AgentManagementAgentProjectionV1,
		metadata: ProjectionMetadata | ApiProjectionMetadata,
		version: 1 | 2,
	): Promise<AgentProjection | AgentProjectionV2> {
		try {
			const { presentation, wire } = await configurationProjection(
				agent.agentId,
				agent.management,
				metadata,
				"presentation",
			);
			const value = {
				schemaVersion: version,
				agentId: agent.agentId,
				name: agent.name,
				description: agent.description,
				source:
					version === 2
						? presentation.source
						: presentation.source.kind === "custom"
							? (() => {
									const source = { ...presentation.source } as Record<
										string,
										unknown
									>;
									delete source.workspaceSnapshots;
									return source;
								})()
							: presentation.source,
				managementStatus: agent.management.status,
				serviceAvailability: agent.management.serviceAvailability,
				configuration:
					version === 2
						? (() => {
								const { actions: _actions, ...configuration } = wire;
								return configuration;
							})()
						: wire,
				capabilities: {
					...presentation.capabilities,
					nativeMetadata: dependencies.nativeMetadataAvailable === true,
				},
				interactionUrl: presentation.interactionUrl,
				...(version === 2 && presentation.connectionAssociation
					? { connectionAssociation: presentation.connectionAssociation }
					: {}),
			};
			return version === 2
				? AgentProjectionV2Schema.parse(value)
				: AgentProjectionV1Schema.parse(value);
		} catch (error) {
			recordHttpFailureContext({ failureStep: "projection.read", error });
			throw error;
		}
	}

	async function configurationProjection(
		agentId: string,
		management: AgentManagementStateV1,
		metadata: ProjectionMetadata | ApiProjectionMetadata,
		managementView?: "presentation",
		readOwners: (
			request: object,
			ownerIds: readonly string[],
			traceId: string,
		) => Promise<readonly unknown[]> = owners,
	) {
		const api = "apiUser" in metadata;
		const user = api ? metadata.apiUser : metadata.identity;
		const result = await dependencies.configurationQuery.read({
			agentId,
			actorId: user.userId,
			organizationIds: user.organizationIds,
			isAdministrator: !api && metadata.identity.roles.includes("system_admin"),
			intent: api ? "api_metadata" : "discover",
		});
		if (result.outcome !== "found") {
			throw new HttpProtocolError("RESOURCE_UNAVAILABLE", metadata.traceId);
		}
		const configuration = result.configuration;
		const [hydratedOwners, presentation] = await Promise.all([
			readOwners(
				metadata.requestScope ?? metadata,
				configuration.ownerIds,
				metadata.traceId,
			),
			dependencies.presentAgent({
				agentId,
				configuration,
				management,
				managementView,
				...(api ? { apiUser: metadata.apiUser } : {}),
			}),
		]);
		if (!sourceMatches(configuration, presentation.source)) {
			throw new HttpProtocolError("DEPENDENCY_UNAVAILABLE", metadata.traceId);
		}
		return {
			configuration,
			presentation,
			wire: {
				owners: hydratedOwners,
				// V1/V2 availability carries people entries only; application
				// entries need a new wire version (Spec §9.2.2, §6.4).
				availability: configuration.availability.filter(
					({ kind }) => kind !== "application",
				),
				modelOptions: presentation.modelOptions,
				defaultModelOptionId: configuration.defaultModelOptionId,
				defaultReasoningLevel: configuration.defaultReasoningLevel,
				actions: [],
				environment: configuration.environment,
				channels: presentation.channels,
				secrets: configuration.secrets,
			},
		};
	}

	async function projectAgent(
		agent: AgentManagementAgentProjectionV1,
		metadata: ProjectionMetadata | ApiProjectionMetadata,
	): Promise<AgentProjection> {
		return (await projectAgentInternal(agent, metadata, 1)) as AgentProjection;
	}
	async function projectAgentV2(
		agent: AgentManagementAgentProjectionV1,
		metadata: ProjectionMetadata | ApiProjectionMetadata,
	): Promise<AgentProjectionV2> {
		return (await projectAgentInternal(
			agent,
			metadata,
			2,
		)) as AgentProjectionV2;
	}

	async function projectApplication(
		input: ProjectionMetadata & {
			readonly application?: AgentManagementApplicationProjectionV1;
		},
		version: 1 | 2,
	) {
		if (!input.application) {
			throw new HttpProtocolError("RESOURCE_UNAVAILABLE", input.traceId);
		}
		const { presentation, wire } = await configurationProjection(
			input.application.agentId,
			input.application.management,
			input,
		);
		const [applicant] = await owners(
			input.requestScope ?? input,
			[input.application.applicantId],
			input.traceId,
		);
		const { actions: _actions, ...configurationV2 } = wire;
		const value = {
			schemaVersion: version,
			applicationId: input.application.applicationId,
			agentId: input.application.agentId,
			name: input.application.name,
			description: input.application.description,
			source:
				version === 1 ? legacySource(presentation.source) : presentation.source,
			status: input.application.management.status,
			resourceProfile: presentation.resourceProfile,
			configuration: version === 1 ? wire : configurationV2,
			submittedAt: input.application.submittedAt.toISOString(),
			updatedAt: (
				input.application.updatedAt ?? input.application.submittedAt
			).toISOString(),
			applicant,
			decision: input.application.decision
				? {
						decidedAt: input.application.decision.decidedAt.toISOString(),
						reason: input.application.decision.reason,
					}
				: null,
		};
		return version === 1
			? AgentApplicationProjectionV1Schema.parse(value)
			: AgentApplicationProjectionV2Schema.parse(value);
	}

	return {
		/**
		 * Agent 详情（#2910）：与 readManagementAgentProjection 相同的可见性与配置读取，
		 * Owner 改为服务端当次解析的有效状态；单个 Owner 失效不让整个详情失败。
		 */
		async readAgentDetailProjection(
			input: ProjectionMetadata & {
				readonly agent?: AgentManagementAgentProjectionV1;
			},
		): Promise<AgentDetailProjection> {
			if (!input.agent) {
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", input.traceId);
			}
			const agent = input.agent;
			try {
				const { presentation, wire } = await configurationProjection(
					agent.agentId,
					agent.management,
					input,
					"presentation",
					(_request, ownerIds, traceId) =>
						describeBrowserOwners(dependencies.identity, ownerIds, traceId),
				);
				const { actions: _actions, ...configuration } = wire;
				return AgentDetailProjectionV1Schema.parse({
					schemaVersion: 1,
					agentId: agent.agentId,
					name: agent.name,
					description: agent.description,
					source: presentation.source,
					managementStatus: agent.management.status,
					serviceAvailability: agent.management.serviceAvailability,
					configuration,
					capabilities: {
						...presentation.capabilities,
						nativeMetadata: dependencies.nativeMetadataAvailable === true,
					},
					interactionUrl: presentation.interactionUrl,
					...(presentation.connectionAssociation
						? { connectionAssociation: presentation.connectionAssociation }
						: {}),
				});
			} catch (error) {
				recordHttpFailureContext({ failureStep: "projection.read", error });
				throw error;
			}
		},
		async readApiAgentProjection(
			input: ApiProjectionMetadata & {
				readonly agent: AgentManagementAgentProjectionV1;
			},
		): Promise<AgentProjection> {
			return projectAgent(input.agent, input);
		},
		async readApiAgentProjectionV2(
			input: ApiProjectionMetadata & {
				readonly agent: AgentManagementAgentProjectionV1;
			},
		) {
			return projectAgentV2(input.agent, input);
		},
		async readApplicationProjection(
			input: ProjectionMetadata & {
				readonly application?: AgentManagementApplicationProjectionV1;
			},
		): Promise<ApplicationProjection> {
			return (await projectApplication(input, 1)) as ApplicationProjection;
		},
		async readApplicationProjectionV2(
			input: ProjectionMetadata & {
				readonly application?: AgentManagementApplicationProjectionV1;
			},
		) {
			return projectApplication(input, 2);
		},

		async readManagementAgentProjection(
			input: ProjectionMetadata & {
				readonly agent?: AgentManagementAgentProjectionV1;
			},
		): Promise<AgentProjection> {
			if (!input.agent) {
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", input.traceId);
			}
			return projectAgent(input.agent, input);
		},
		async readManagementAgentProjectionV2(
			input: ProjectionMetadata & {
				readonly agent?: AgentManagementAgentProjectionV1;
			},
		) {
			if (!input.agent)
				throw new HttpProtocolError("RESOURCE_UNAVAILABLE", input.traceId);
			return projectAgentV2(input.agent, input);
		},

		async readConfigurationAgentProjection(
			input: ProjectionMetadata & { readonly agentId: string },
		): Promise<AgentProjection | null> {
			const scope = input.identity.roles.includes("system_admin")
				? ({ kind: "administrator" } as const)
				: ({ kind: "owner", ownerId: input.identity.userId } as const);
			const agent = await dependencies.managementQuery.getAgent(
				scope,
				input.agentId,
			);
			return agent ? projectAgent(agent, input) : null;
		},
		async readConfigurationAgentProjectionV2(
			input: ProjectionMetadata & { readonly agentId: string },
		) {
			const scope = input.identity.roles.includes("system_admin")
				? ({ kind: "administrator" } as const)
				: ({ kind: "owner", ownerId: input.identity.userId } as const);
			const agent = await dependencies.managementQuery.getAgent(
				scope,
				input.agentId,
			);
			return agent ? projectAgentV2(agent, input) : null;
		},
	};
}
