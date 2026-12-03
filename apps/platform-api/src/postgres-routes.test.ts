import { createHash } from "node:crypto";
import { once } from "node:events";

import {
	AgentApplicationProjectionV2Schema,
	AgentDetailProjectionV1Schema,
	AgentProjectionV2Schema,
	BrowserSessionProjectionV1Schema,
	ConversationDetailProjectionV1Schema,
	ConversationDetailProjectionV2Schema,
	ConversationProjectionV1Schema,
	ConversationSseMessageV2Schema,
	ExecutionDetailProjectionV2Schema,
	PilotProtocolErrorV1Schema,
	PlatformAuditProjectionV1Schema,
	PlatformAuditProjectionV2Schema,
} from "@agent-infra/contracts/pilot";
import {
	createAgentConfigurationUseCaseV1,
	createAgentManagementV1,
	createApplicationFoundationUseCaseV1,
	createApplicationRevisionUseCaseV1,
	createConversationExecutionUseCaseV1,
} from "@agent-infra/platform-core";
import { FakeAgentConfigurationAdmissionsV1 } from "@agent-infra/platform-core/testing";
import {
	migratePlatformDatabase,
	PostgresAgentConfigurationQueryV1,
	PostgresAgentConfigurationTransactionV1,
	PostgresAgentManagementQueryV1,
	PostgresAgentManagementTransactionV1,
	PostgresApplicationFoundationTransactionV1,
	PostgresApplicationRevisionTransactionV1,
	PostgresConversationExecutionTransactionV1,
	PostgresConversationQueryV1,
	PostgresPlatformAuditQueryV1,
} from "@agent-infra/platform-store";
import { serve } from "@hono/node-server";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The #4308 mixed-snapshot regression drives the actual Web draft builder; its
// only alias import is a pure text helper.
vi.mock(
	"@/lib/cjk-spacing",
	async () => import("../../web/src/lib/cjk-spacing.ts"),
);

import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { markSessionSandboxReadyFixture } from "../../../packages/platform-store/src/session-sandbox.fixture.js";
import { createPlatformApp } from "./app.js";
import type { IdentityAdapter, IdentityContext } from "./http/identity.js";
import { createPlatformProjectionReaders } from "./projection.js";

const source = {
	kind: "custom" as const,
	imageDigest: `sha256:${"a".repeat(64)}`,
	admissionRevision: "image-admission-1",
	interactionMode: "platform-adapter" as const,
	connectionEnabled: false,
};
const identities = {
	owner: {
		schemaVersion: 1,
		userId: "user-owner",
		displayName: "Owner",
		accountStatus: "active",
		organizationIds: ["org-1"],
		roles: ["employee"],
		authorizationRevision: "authorization-1",
	},
	admin: {
		schemaVersion: 1,
		userId: "user-admin",
		displayName: "Administrator",
		accountStatus: "active",
		organizationIds: ["org-admin"],
		roles: ["employee", "system_admin"],
		authorizationRevision: "authorization-1",
	},
	attacker: {
		schemaVersion: 1,
		userId: "user-attacker",
		displayName: "Attacker",
		accountStatus: "active",
		organizationIds: ["org-other"],
		roles: ["employee"],
		authorizationRevision: "authorization-1",
	},
} as const satisfies Record<string, IdentityContext>;

const applicationBody = {
	schemaVersion: 2 as const,
	name: "Release assistant",
	description: "Helps the release team",
	source: {
		kind: "custom" as const,
		imageReference: "registry.example/agent:v1",
		interactionMode: "platform-adapter" as const,
	},
	coOwnerIds: [],
	availability: [{ kind: "organization" as const, organizationId: "org-1" }],
	environment: [],
	secrets: [],
};

type Closable = { close(): Promise<void> };
let testDatabase: PostgresTestDatabase | undefined;
const adapters: Closable[] = [];
let app: ReturnType<typeof createPlatformApp>;
let database: ReturnType<typeof postgres>;
const generatedClientV2 = await import(
	new URL("../../web/src/pilot/generated-v2/client/index.ts", import.meta.url)
		.href
);
const generatedSdkV2 = await import(
	new URL("../../web/src/pilot/generated-v2/sdk.gen.ts", import.meta.url).href
);

let managementUseCase: ReturnType<typeof createAgentManagementV1>;
let managementQuery: PostgresAgentManagementQueryV1;
let currentBrowserAdmin: IdentityContext = identities.admin;
let identityDependencyFails = false;
const ownerStatuses = new Map<
	string,
	"active" | "disabled" | "departed" | "unavailable"
>();
const describedOwnerIds: string[][] = [];

const administratorReadFixtures = [
	{ status: "creating", owner: "owner" },
	{ status: "available", owner: "attacker" },
	{ status: "stopped", owner: "owner" },
	{ status: "creation_failed", owner: "attacker" },
	{ status: "disabled", owner: "owner" },
	{ status: "pending_approval", owner: "owner" },
	{ status: "rejected", owner: "attacker" },
] as const;
const administratorReadResources = administratorReadFixtures.map(
	(fixture, index) => ({
		...fixture,
		agentId: `zz-admin-read-${index}`,
		applicationId: `application-admin-read-${index}`,
		idempotencyKey: `admin-read-${index}`,
	}),
);

function requestHeaders(
	identity: keyof typeof identities,
	idempotencyKey?: string,
) {
	return {
		"x-test-identity": identity,
		...(idempotencyKey === undefined
			? {}
			: { "Idempotency-Key": idempotencyKey }),
	};
}

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("platform-http-routes");
	await migratePlatformDatabase({ databaseUrl: testDatabase.databaseUrl });
	const databaseUrl = testDatabase.databaseUrl;
	database = postgres(databaseUrl);
	adapters.push({ close: () => database.end() });
	const foundationTransaction = new PostgresApplicationFoundationTransactionV1({
		databaseUrl,
	});
	const revisionTransaction = new PostgresApplicationRevisionTransactionV1({
		databaseUrl,
	});
	const managementTransaction = new PostgresAgentManagementTransactionV1({
		databaseUrl,
	});
	managementQuery = new PostgresAgentManagementQueryV1({ databaseUrl });
	const configurationTransaction = new PostgresAgentConfigurationTransactionV1({
		databaseUrl,
	});
	const configurationQuery = new PostgresAgentConfigurationQueryV1({
		databaseUrl,
	});
	const auditQuery = new PostgresPlatformAuditQueryV1({ databaseUrl });
	const conversationTransaction =
		new PostgresConversationExecutionTransactionV1({
			databaseUrl,
		});
	const conversationQuery = new PostgresConversationQueryV1({ databaseUrl });
	adapters.push(
		foundationTransaction,
		revisionTransaction,
		managementTransaction,
		managementQuery,
		configurationTransaction,
		configurationQuery,
		conversationTransaction,
		conversationQuery,
		auditQuery,
	);

	const foundationAdmissions = new FakeAgentConfigurationAdmissionsV1({
		authorizations: [
			...[
				"agent-run",
				"agent-withdraw",
				"agent-v2",
				"agent-owner-status",
				"agent-admin-out-of-scope",
				"agent-app-scope",
				"agent-app-stale",
				"agent-app-mixed",
			].map((agentId) => ({
				agentId,
				owner: "owner" as const,
			})),
			{ agentId: "agent-owner-status-other", owner: "attacker" as const },
			...administratorReadResources,
		].map(({ agentId, owner }) => ({
			agentId,
			actorId: identities[owner].userId,
			authorizationRevision: "authorization-1",
			authorityContext: {
				schemaVersion: 1 as const,
				users: [
					{
						userId: identities[owner].userId,
						accountStatus: "active" as const,
					},
				],
				organizationIds: ["org-1", "org-other"],
			},
		})),
		images: [{ selection: applicationBody.source, source }],
		models: [],
		modelCredentials: [],
		channelBindings: [],
		channelRevision: "channels-1",
	});
	const configurationAdmissions = new FakeAgentConfigurationAdmissionsV1({
		authorizations: [],
		images: [{ selection: applicationBody.source, source }],
		models: [],
		modelCredentials: [],
		channelBindings: [],
		channelRevision: "channels-1",
	});
	const authorizationAdmission = {
		async authorize(input: {
			schemaVersion: 1;
			agentId: string;
			actorId: string;
			requestId: string;
			traceId: string;
		}) {
			const state = await managementTransaction.resolveAgentAccessState(
				input.agentId,
			);
			const actor: IdentityContext | undefined = (
				Object.values(identities) as IdentityContext[]
			).find((identity) => identity.userId === input.actorId);
			if (
				!state ||
				!actor ||
				(!state.ownerIds.includes(actor.userId) &&
					!actor.roles.includes("system_admin"))
			) {
				return {
					schemaVersion: 1 as const,
					status: "rejected" as const,
					agentId: input.agentId,
					actorId: input.actorId,
				};
			}
			return {
				schemaVersion: 1 as const,
				status: "admitted" as const,
				agentId: input.agentId,
				actorId: input.actorId,
				authorizationRevision: "authorization-1",
				accessAuthority: {
					state,
					actorContext: {
						schemaVersion: 1 as const,
						userId: actor.userId,
						accountStatus: "active" as const,
						organizationIds: actor.organizationIds,
						isAdministrator: actor.roles.includes("system_admin"),
					},
					authorityContext: {
						schemaVersion: 1 as const,
						users: state.ownerIds.map((userId) => ({
							userId,
							accountStatus: "active" as const,
						})),
						organizationIds: ["org-1"],
					},
				},
			};
		},
	};
	const sharedAdmissions = {
		authorizationAdmission,
		imageAdmission: configurationAdmissions,
		modelAdmission: configurationAdmissions,
		secretAdmission: configurationAdmissions,
		channelAdmission: configurationAdmissions,
	};
	const foundation = createApplicationFoundationUseCaseV1({
		transaction: foundationTransaction,
		authorizationAdmission: foundationAdmissions,
		imageAdmission: foundationAdmissions,
		modelAdmission: foundationAdmissions,
		secretAdmission: foundationAdmissions,
		channelAdmission: foundationAdmissions,
	});
	const revision = createApplicationRevisionUseCaseV1({
		transaction: revisionTransaction,
		...sharedAdmissions,
	});
	managementUseCase = createAgentManagementV1(managementTransaction);
	const configurationUseCase = createAgentConfigurationUseCaseV1({
		transaction: configurationTransaction,
		...sharedAdmissions,
		applicationAdmission: {
			confirmActiveApplications: (request) =>
				configurationQuery.confirmActiveApplications(request),
		},
	});

	const identityAdapter: IdentityAdapter = {
		async resolve(request) {
			if (identityDependencyFails)
				throw new Error("private-identity-dependency-detail");
			// Controlled browser identities; this test does not claim real directory/session acceptance.
			const cookie = request.headers.get("Cookie");
			if (cookie === "test-browser-session=admin") return currentBrowserAdmin;
			if (cookie === "test-browser-session=disabled")
				return { ...identities.admin, accountStatus: "disabled" };
			if (cookie === "test-browser-session=disabled-owner")
				return { ...identities.owner, accountStatus: "disabled" };
			if (cookie === "test-browser-session=owner") return identities.owner;
			if (cookie === "test-browser-session=other-owner")
				return identities.attacker;
			const key = request.headers.get("x-test-identity") as
				| keyof typeof identities
				| null;
			return key ? (identities[key] ?? null) : null;
		},
		async hydrateUsers(userIds) {
			return userIds.map((userId) => {
				const identity = Object.values(identities).find(
					(candidate) => candidate.userId === userId,
				);
				if (!identity) throw new Error("unknown test identity");
				return {
					userId,
					displayName: identity.displayName,
					roles: identity.roles,
				};
			});
		},
		// 受控的 Owner 当前状态（#2910）；记录每次被查询的 Owner，用于核对不越过可见 Agent。
		async describeOwners(userIds) {
			describedOwnerIds.push([...userIds]);
			return userIds.map((userId) => {
				const identity = Object.values(identities).find(
					(candidate) => candidate.userId === userId,
				);
				if (!identity) throw new Error("unknown test identity");
				const status = ownerStatuses.get(userId) ?? "active";
				return {
					userId,
					displayName: status === "departed" ? null : identity.displayName,
					status,
				};
			});
		},
	};
	const projectionReaders = createPlatformProjectionReaders({
		identity: identityAdapter,
		managementQuery,
		configurationQuery,
		nativeMetadataAvailable: true,
		presentAgent: async ({ configuration }) => {
			if (configuration.source.kind !== "custom") {
				throw new Error("unexpected test source");
			}
			return {
				source: {
					kind: "custom",
					imageReference: applicationBody.source.imageReference,
					interactionMode: "platform-adapter",
				},
				resourceProfile: {
					profileId: "standard-medium",
					displayName: "Standard medium",
					estimatedResources: {
						cpuMillicores: 2000,
						memoryMiB: 4096,
						storageGiB: 20,
					},
				},
				modelOptions: configuration.modelOptions.map((option) => ({
					optionId: option.optionId,
					modelId: option.modelId,
					reasoningLevels: [...option.reasoningLevels],
					displayName: option.modelId,
				})),
				channels: [
					{ kind: "web", status: "available" },
					...configuration.channelKinds.map((kind) => ({
						kind,
						status: "bound" as const,
					})),
				],
				capabilities: {
					modelSelection: false,
					attachments: false,
					resultFiles: false,
					connection: false,
					supplementaryInstruction: false,
				},
				interactionUrl: null,
			};
		},
	});
	const conversationAuthorization = {
		async authorize(
			identity: IdentityContext,
			request: {
				readonly agentId?: string;
				readonly conversationId?: string;
			},
		) {
			let agentId = request.agentId;
			if (request.conversationId) {
				agentId = (
					await conversationQuery.getAuthorizationTarget(
						{ actorId: identity.userId, channelId: "web" },
						request.conversationId,
					)
				)?.agentId;
			}
			if (!agentId) return { outcome: "denied" as const };
			const agent = await managementQuery.getAgent(
				{
					kind: "user",
					userId: identity.userId,
					organizationIds: identity.organizationIds,
				},
				agentId,
			);
			return agent
				? {
						outcome: "allowed" as const,
						authority: {
							schemaVersion: 1 as const,
							actorId: identity.userId,
							agentId,
							channelId: "web",
							authorizationRevision: identity.authorizationRevision,
							supportsSupplementaryInstruction: false,
						},
					}
				: { outcome: "denied" as const };
		},
	};

	app = createPlatformApp({
		maintenanceTerminalAccess: {
			identity: identityAdapter,
			readAccess: (scope) =>
				configurationQuery.readMaintenanceTerminalAccess(scope),
		},
		management: {
			identity: identityAdapter,
			foundation,
			revision,
			management: managementUseCase,
			configuration: configurationUseCase,
			query: managementQuery,
			allocateApplicationIds: async ({ idempotencyKey }) => {
				const resource = administratorReadResources.find(
					(entry) => entry.idempotencyKey === idempotencyKey,
				);
				if (resource)
					return {
						applicationId: resource.applicationId,
						agentId: resource.agentId,
					};
				return idempotencyKey === "create-withdraw"
					? { applicationId: "application-withdraw", agentId: "agent-withdraw" }
					: idempotencyKey === "create-v2"
						? { applicationId: "application-v2", agentId: "agent-v2" }
						: idempotencyKey === "create-app-scope"
							? {
									applicationId: "application-app-scope",
									agentId: "agent-app-scope",
								}
							: idempotencyKey === "create-app-stale"
								? {
										applicationId: "application-app-stale",
										agentId: "agent-app-stale",
									}
								: idempotencyKey === "create-app-mixed"
									? {
											applicationId: "application-app-mixed",
											agentId: "agent-app-mixed",
										}
									: idempotencyKey === "create-owner-status"
										? {
												applicationId: "application-owner-status",
												agentId: "agent-owner-status",
											}
										: idempotencyKey === "create-owner-status-other"
											? {
													applicationId: "application-owner-status-other",
													agentId: "agent-owner-status-other",
												}
											: idempotencyKey === "create-admin-out-of-scope"
												? {
														applicationId: "application-admin-out-of-scope",
														agentId: "agent-admin-out-of-scope",
													}
												: {
														applicationId: "application-run",
														agentId: "agent-run",
													};
			},
			prepareSecretReplacements: async () => ({ secrets: [] }),
			readApplicationProjection: projectionReaders.readApplicationProjection,
			readAgentProjection: projectionReaders.readManagementAgentProjection,
			readAgentDetailProjection: projectionReaders.readAgentDetailProjection,
		},
		configuration: {
			identity: identityAdapter,
			configuration: configurationUseCase,
			configurationQuery,
			readAgentProjection: projectionReaders.readConfigurationAgentProjection,
			prepareSecretReplacements: async () => ({
				secrets: [],
				modelCredentialOptionIds: [],
			}),
		},
		conversation: {
			identity: identityAdapter,
			authorization: conversationAuthorization,
			commands: (identity) =>
				createConversationExecutionUseCaseV1({
					transaction: conversationTransaction,
					authorization: {
						authorize: (request) =>
							conversationAuthorization.authorize(identity, request),
					},
				}),
			query: conversationQuery,
		},
		sessionAudit: { identity: identityAdapter, audit: auditQuery },
	});
}, 120_000);

afterAll(async () => {
	for (const adapter of adapters.reverse()) await adapter.close();
	await testDatabase?.stop();
});

describe("PostgreSQL Platform HTTP integration", () => {
	it("serves the management journey and blocks cross-user attacks", async () => {
		const ownerHeaders = {
			...requestHeaders("owner", "create-run"),
			"content-type": "application/json",
		};
		const retired = await app.request("/api/v1/agent-applications", {
			method: "POST",
			headers: ownerHeaders,
			body: JSON.stringify({
				...applicationBody,
				schemaVersion: 1,
				actions: [],
			}),
		});
		expect(retired.status).toBe(400);
		expect(await retired.json()).toMatchObject({
			code: "INVALID_REQUEST",
			message: "This Agent management API version is retired. Use /api/v2.",
		});
		expect(
			(
				await app.request("/api/v2/agent-applications", {
					method: "POST",
					headers: ownerHeaders,
					body: JSON.stringify(applicationBody),
				})
			).status,
		).toBe(201);
		const { secrets: _secrets, ...updatedBody } = applicationBody;
		expect(
			(
				await app.request("/api/v2/agent-applications/application-run", {
					method: "PUT",
					headers: {
						...requestHeaders("owner", "update-run"),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						...updatedBody,
						name: "Release assistant v2",
					}),
				})
			).status,
		).toBe(200);
		expect(
			(
				await app.request("/api/v2/agent-applications", {
					method: "POST",
					headers: {
						...requestHeaders("owner", "create-withdraw"),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						...applicationBody,
						name: "Withdrawn assistant",
					}),
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(
					"/api/v2/agent-applications/application-withdraw/withdraw",
					{
						method: "POST",
						headers: requestHeaders("owner", "withdraw-1"),
					},
				)
			).status,
		).toBe(200);
		const applications = await app.request("/api/v2/agent-applications", {
			headers: requestHeaders("owner"),
		});
		expect(applications.status).toBe(200);
		expect(
			((await applications.json()) as { items: unknown[] }).items,
		).toHaveLength(2);
		const applicationDetail = await app.request(
			"/api/v2/agent-applications/application-run",
			{ headers: requestHeaders("owner") },
		);
		for (const agentId of ["agent-run", "agent-withdraw"]) {
			const response = await app.request(
				`/api/v2/agents/${agentId}/maintenance-terminal/access`,
				{ headers: requestHeaders("owner") },
			);
			expect(response.status).toBe(403);
		}
		expect(applicationDetail.status).toBe(200);
		expect(
			AgentApplicationProjectionV2Schema.safeParse(
				await applicationDetail.json(),
			).success,
		).toBe(true);

		const adminHeaders = requestHeaders("admin", "approve-run");
		const pending = await app.request("/api/v2/admin/agent-applications", {
			headers: requestHeaders("admin"),
		});
		expect(pending.status).toBe(200);
		expect(((await pending.json()) as { items: unknown[] }).items).toHaveLength(
			1,
		);
		expect(
			(
				await app.request(
					"/api/v2/admin/agent-applications/application-run/decision",
					{
						method: "POST",
						headers: { ...adminHeaders, "content-type": "application/json" },
						body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
					},
				)
			).status,
		).toBe(200);
		const agents = await app.request("/api/v2/agents", {
			headers: requestHeaders("owner"),
		});
		expect(agents.status).toBe(200);
		expect(((await agents.json()) as { items: unknown[] }).items).toHaveLength(
			1,
		);
		const agentDetail = await app.request("/api/v2/agents/agent-run", {
			headers: requestHeaders("owner"),
		});
		expect(agentDetail.status).toBe(200);
		const maintenance = "/api/v2/agents/agent-run/maintenance-terminal/access";
		for (const [identity, status] of [
			["owner", 204],
			["admin", 403],
			["other-owner", 403],
			["disabled-owner", 403],
		] as const) {
			const response = await app.request(maintenance, {
				headers: { Cookie: `test-browser-session=${identity}` },
			});
			expect(response.status).toBe(status);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		}
		const agentDetailProjection = AgentProjectionV2Schema.parse(
			await agentDetail.json(),
		);
		expect(agentDetailProjection.capabilities.nativeMetadata).toBe(true);
		expect(
			(
				await app.request("/api/v2/agents/agent-run/configuration", {
					method: "PUT",
					headers: {
						...requestHeaders("owner", "configuration-1"),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						schemaVersion: 2,
						environment: [{ name: "LOG_LEVEL", value: "debug" }],
					}),
				})
			).status,
		).toBe(200);

		const v2Create = await app.request("/api/v2/agent-applications", {
			method: "POST",
			headers: {
				...requestHeaders("owner", "create-v2"),
				"content-type": "application/json",
			},
			body: JSON.stringify(applicationBody),
		});
		expect(v2Create.status).toBe(201);
		expect(
			AgentApplicationProjectionV2Schema.safeParse(await v2Create.json())
				.success,
		).toBe(true);

		const v2Decision = await app.request(
			"/api/v2/admin/agent-applications/application-v2/decision",
			{
				method: "POST",
				headers: {
					...requestHeaders("admin", "approve-v2"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
			},
		);
		expect(v2Decision.status).toBe(200);
		expect(
			AgentApplicationProjectionV2Schema.safeParse(await v2Decision.json())
				.success,
		).toBe(true);

		const v2Configuration = await app.request(
			"/api/v2/agents/agent-v2/configuration",
			{
				method: "PUT",
				headers: {
					...requestHeaders("owner", "configuration-v2"),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					schemaVersion: 2,
					environment: [{ name: "LOG_LEVEL", value: "debug-v2" }],
				}),
			},
		);
		expect(v2Configuration.status).toBe(200);
		expect(
			AgentProjectionV2Schema.safeParse(await v2Configuration.json()).success,
		).toBe(true);
		const v2Agents = await app.request("/api/v2/agents?scope=owner", {
			headers: requestHeaders("owner"),
		});
		expect(v2Agents.status).toBe(200);
		expect(
			((await v2Agents.json()) as { items: unknown[] }).items.some(
				(item) => AgentProjectionV2Schema.safeParse(item).success,
			),
		).toBe(true);
		const attackerV2Application = await app.request(
			"/api/v2/agent-applications/application-v2",
			{ headers: requestHeaders("attacker") },
		);
		expect(attackerV2Application.status).toBe(404);
		const attackerV2Approval = await app.request(
			"/api/v2/admin/agent-applications/application-v2/decision",
			{
				method: "POST",
				headers: {
					...requestHeaders("attacker", "attacker-approve-v2"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
			},
		);
		expect(attackerV2Approval.status).toBe(403);
		const attackerV2Configuration = await app.request(
			"/api/v2/agents/agent-v2/configuration",
			{
				method: "PUT",
				headers: {
					...requestHeaders("attacker", "attacker-configuration-v2"),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					schemaVersion: 2,
					environment: [{ name: "LOG_LEVEL", value: "attacker" }],
				}),
			},
		);
		expect(attackerV2Configuration.status).toBe(404);

		const createdConversation = await app.request(
			"/api/v1/agents/agent-run/conversations",
			{
				method: "POST",
				headers: {
					...requestHeaders("owner", "conversation-create-1"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1 }),
			},
		);
		expect(createdConversation.status).toBe(201);
		const conversation = ConversationProjectionV1Schema.parse(
			await createdConversation.json(),
		);
		await markSessionSandboxReadyFixture(database, conversation.conversationId);
		const sentMessage = await app.request(
			`/api/v1/conversations/${conversation.conversationId}/messages`,
			{
				method: "POST",
				headers: {
					...requestHeaders("owner", "conversation-message-1"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1, text: "Run it" }),
			},
		);
		expect(sentMessage.status).toBe(202);
		const accepted = (await sentMessage.json()) as { executionId: string };

		// 此旅程没有运行 Worker 就绪调谐，批准后的 Agent 仍在创建。验证拥有者的历史读取。
		expect(
			await database`select status, service_availability from platform.agent_applications
			where agent_id = 'agent-run'`,
		).toEqual([{ status: "creating", service_availability: null }]);
		const conversationList = await app.request(
			"/api/v1/agents/agent-run/conversations?includeReadOnly=true",
			{ headers: requestHeaders("owner") },
		);
		expect(conversationList.status).toBe(200);
		expect(
			((await conversationList.json()) as { items: unknown[] }).items,
		).toHaveLength(1);
		const conversationDetail = await app.request(
			`/api/v1/conversations/${conversation.conversationId}`,
			{ headers: requestHeaders("owner") },
		);
		expect(conversationDetail.status).toBe(200);
		expect(
			ConversationDetailProjectionV1Schema.parse(
				await conversationDetail.json(),
			).messages,
		).toEqual([expect.objectContaining({ role: "user", text: "Run it" })]);
		// Controlled persisted Runtime facts prove this HTTP/Store slice, not Driver execution.
		const events = [
			{ type: "text.delta", text: "synthetic MAIN-01 output" },
			{
				schemaVersion: 2,
				type: "execution.operation",
				fact: {
					kind: "model",
					operationRef: "main01-operation",
					attemptRef: "main01-attempt",
					phase: "intent",
					model: {
						configVersion: "revision-1",
						modelOptionId: "option-1",
						modelId: "model-1",
						reasoningLevel: "medium",
					},
				},
			},
		];
		for (const [offset, event] of events.entries()) {
			const eventId = `main01-event-${offset + 1}`;
			await database.unsafe(
				`insert into platform.conversation_events
				(event_id,conversation_id,execution_id,adapter_event_key,sequence,conversation_cursor,event_type,event_payload,event_digest,runtime_cursor,source,occurred_at)
				values($1,$2,$3,$1,$4,$4,$5,$6::text::jsonb,$7,$1,'runtime',now())`,
				[
					eventId,
					conversation.conversationId,
					accepted.executionId,
					offset + 1,
					event.type,
					JSON.stringify(event),
					createHash("sha256").update(JSON.stringify(event)).digest("hex"),
				],
			);
		}
		await database.unsafe(
			"update platform.conversations set last_conversation_cursor=2 where id=$1",
			[conversation.conversationId],
		);
		await database.unsafe(
			"update platform.conversation_executions set last_event_sequence=2,last_runtime_cursor='main01-event-2' where execution_id=$1",
			[accepted.executionId],
		);
		const clientV2 = generatedClientV2.createClient({
			baseUrl: "https://platform.example.test",
			headers: requestHeaders("owner"),
			fetch: async (input: string | URL | Request, init?: RequestInit) =>
				app.fetch(input instanceof Request ? input : new Request(input, init)),
		});
		const v2 = await generatedSdkV2.getConversationV2({
			client: clientV2,
			path: { conversationId: conversation.conversationId },
		});
		expect(v2.response.status).toBe(200);
		const history = ConversationDetailProjectionV2Schema.parse(v2.data);
		expect(
			history.events.map((event) => [event.schemaVersion, event.eventId]),
		).toEqual([
			[1, "main01-event-1"],
			[2, "main01-event-2"],
		]);
		const executionV2 = await generatedSdkV2.getExecutionDetailV2({
			client: clientV2,
			path: {
				conversationId: conversation.conversationId,
				executionId: accepted.executionId,
			},
		});
		expect(executionV2.response.status).toBe(200);
		expect(
			ExecutionDetailProjectionV2Schema.parse(executionV2.data).events,
		).toEqual(history.events);
		expect(
			(
				await generatedSdkV2.getConversationV2({
					client: clientV2,
					path: { conversationId: conversation.conversationId },
				})
			).data,
		).toEqual(v2.data);
		const firstEvent = history.events[0];
		if (!firstEvent) throw new Error("Missing persisted MAIN-01 event");
		for (const [selector, expected] of [
			[{}, history.events],
			[
				{ query: { cursor: firstEvent.conversationCursor } },
				history.events.slice(1),
			],
			[
				{ headers: { "Last-Event-ID": firstEvent.eventId } },
				history.events.slice(1),
			],
		] as const) {
			const abort = new AbortController();
			const timeout = setTimeout(() => abort.abort(), 5000);
			try {
				const { stream } = await generatedSdkV2.streamConversationEventsV2({
					client: clientV2,
					path: { conversationId: conversation.conversationId },
					...selector,
					signal: abort.signal,
					sseMaxRetryAttempts: 1,
				});
				const received = [];
				for await (const data of stream) {
					const event = ConversationSseMessageV2Schema.parse(data);
					if (event.kind !== "event") continue;
					received.push(event);
					if (received.length === expected.length) break;
				}
				expect(received).toEqual(expected);
			} finally {
				abort.abort();
				clearTimeout(timeout);
			}
		}
		for (const target of [
			conversation.conversationId,
			`missing-${conversation.conversationId}`,
		]) {
			for (const path of [
				`/api/v2/conversations/${target}`,
				`/api/v2/conversations/${target}/executions/${accepted.executionId}`,
				`/api/v2/conversations/${target}/events`,
			]) {
				const denied = await app.request(path, {
					headers: requestHeaders("attacker"),
				});
				expect(denied.status).toBe(404);
				expect(await denied.json()).toMatchObject({
					code: "RESOURCE_UNAVAILABLE",
				});
			}
		}
		for (const path of [
			`/api/v1/conversations/${conversation.conversationId}`,
			`/api/v1/conversations/missing-${conversation.conversationId}`,
		]) {
			const denied = await app.request(path, {
				headers: requestHeaders("attacker"),
			});
			expect(denied.status).toBe(404);
			expect(await denied.json()).toMatchObject({
				code: "RESOURCE_UNAVAILABLE",
			});
		}
		const disableAgentRun = () =>
			app.request("/api/v2/agents/agent-run/lifecycle", {
				method: "POST",
				headers: {
					...requestHeaders("admin", "disable-1"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1, command: "disable" }),
			});
		expect((await disableAgentRun()).status).toBe(202);
		// 同一个 Idempotency-Key 重放已提交的命令：得到原结果而不是 409，也不再产生写入（#2607）。
		expect((await disableAgentRun()).status).toBe(202);
		const session = await app.request("/api/v1/session", {
			headers: requestHeaders("owner"),
		});
		expect(session.status).toBe(200);
		expect(
			BrowserSessionProjectionV1Schema.safeParse(await session.json()).success,
		).toBe(true);
		const audit = await app.request("/api/v1/admin/audit", {
			headers: requestHeaders("admin"),
		});
		expect(audit.status).toBe(200);
		const auditItems = ((await audit.json()) as { items: unknown[] }).items;
		expect(auditItems.length).toBeGreaterThan(0);
		expect(
			auditItems.filter(
				(item) =>
					(item as { action?: string; subjectId?: string }).action ===
						"agent.lifecycle.disabled" &&
					(item as { subjectId?: string }).subjectId === "agent-run",
			),
		).toHaveLength(1);
		expect(
			auditItems.every(
				(item) => PlatformAuditProjectionV1Schema.safeParse(item).success,
			),
		).toBe(true);
		const auditV2 = await app.request("/api/v2/admin/audit", {
			headers: requestHeaders("admin"),
		});
		expect(auditV2.status).toBe(200);
		expect(
			((await auditV2.json()) as { items: unknown[] }).items.every(
				(item) => PlatformAuditProjectionV2Schema.safeParse(item).success,
			),
		).toBe(true);

		const applicationBeforeAttack = await app.request(
			"/api/v2/agent-applications/application-run",
			{ headers: requestHeaders("owner") },
		);
		const agentBeforeAttack = await app.request("/api/v2/agents/agent-run", {
			headers: requestHeaders("owner"),
		});
		const applicationSnapshot = await applicationBeforeAttack.json();
		const agentSnapshot = await agentBeforeAttack.json();
		const deniedWrites = [
			await app.request("/api/v2/agent-applications/application-run", {
				method: "PUT",
				headers: {
					...requestHeaders("attacker", "attack-update"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ ...updatedBody, name: "Attacker update" }),
			}),
			await app.request("/api/v2/agent-applications/application-run/withdraw", {
				method: "POST",
				headers: requestHeaders("attacker", "attack-withdraw"),
			}),
			await app.request("/api/v2/agents/agent-run/configuration", {
				method: "PUT",
				headers: {
					...requestHeaders("attacker", "attack-configuration"),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					schemaVersion: 2,
					environment: [{ name: "ATTACKED", value: "true" }],
				}),
			}),
			await app.request("/api/v2/agents/agent-run/lifecycle", {
				method: "POST",
				headers: {
					...requestHeaders("attacker", "attack-lifecycle"),
					"content-type": "application/json",
				},
				body: JSON.stringify({ schemaVersion: 1, command: "stop" }),
			}),
			await app.request(
				"/api/v2/admin/agent-applications/application-run/decision",
				{
					method: "POST",
					headers: {
						...requestHeaders("attacker", "attack-decision"),
						"content-type": "application/json",
					},
					body: JSON.stringify({
						schemaVersion: 1,
						decision: "reject",
						reason: "attacker decision",
					}),
				},
			),
		];
		expect(deniedWrites.map(({ status }) => status)).toEqual([
			404, 404, 404, 404, 403,
		]);
		expect(
			await (
				await app.request("/api/v2/agent-applications/application-run", {
					headers: requestHeaders("owner"),
				})
			).json(),
		).toEqual(applicationSnapshot);
		expect(
			await (
				await app.request("/api/v2/agents/agent-run", {
					headers: requestHeaders("owner"),
				})
			).json(),
		).toEqual(agentSnapshot);
		const auditAfterAttacks = await app.request("/api/v1/admin/audit", {
			headers: requestHeaders("admin"),
		});
		expect(
			((await auditAfterAttacks.json()) as { items: unknown[] }).items,
		).toEqual(auditItems);

		for (const response of [
			await app.request("/api/v2/agent-applications/application-run", {
				headers: requestHeaders("attacker"),
			}),
			await app.request("/api/v2/agents/agent-run", {
				headers: requestHeaders("attacker"),
			}),
			await app.request("/api/v1/admin/audit", {
				headers: requestHeaders("attacker"),
			}),
			await app.request("/api/v2/admin/audit", {
				headers: requestHeaders("attacker"),
			}),
		]) {
			expect([403, 404]).toContain(response.status);
		}
	});

	it("adds and removes independent applications through the Owner V5 configuration and keeps them from V2 (#4283)", async () => {
		await database`
			insert into platform.platform_applications
				(id, name, responsible_user_id, status, authorization_revision)
			values ('app-active', 'Active app', ${identities.owner.userId}, 'active', 'app-active-1'),
				('app-disabled', 'Disabled app', ${identities.owner.userId}, 'disabled', 'app-disabled-1'),
				('user-owner', 'Same bare ID', ${identities.attacker.userId}, 'active', 'user-owner-1')
		`;
		expect(
			(
				await app.request("/api/v2/agent-applications", {
					method: "POST",
					headers: {
						...requestHeaders("owner", "create-app-scope"),
						"content-type": "application/json",
					},
					body: JSON.stringify({ ...applicationBody, name: "App scope" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(
					"/api/v2/admin/agent-applications/application-app-scope/decision",
					{
						method: "POST",
						headers: {
							...requestHeaders("admin", "approve-app-scope"),
							"content-type": "application/json",
						},
						body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
					},
				)
			).status,
		).toBe(200);
		const put = (
			key: string,
			body: object,
			identity: keyof typeof identities = "owner",
		) =>
			app.request("/api/v2/agents/agent-app-scope/configuration", {
				method: "PUT",
				headers: {
					...requestHeaders(identity, key),
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});
		const scope = async (identity: keyof typeof identities = "owner") => {
			const response = await app.request(
				"/api/v2/agents/agent-app-scope/configuration/availability",
				{ headers: requestHeaders(identity) },
			);
			return {
				status: response.status,
				cacheControl: response.headers.get("cache-control"),
				body: (await response.json()) as unknown,
			};
		};
		const rows = () =>
			database<{ target_type: string; target_id: string }[]>`
				select target_type::text, target_id from platform.agent_availability
				where agent_id = 'agent-app-scope' order by target_type::text, target_id
			`.then((result) => result.map((row) => ({ ...row })));
		const accessAudits = () =>
			database`
				select count(*)::int as count from platform.audit_events
				where action = 'agent.access.updated' and target_id = 'agent-app-scope'
			`.then(([row]) => row?.count as number);
		// V5 is bound to the management revision read with the whole scope.
		const revision = async () =>
			((await scope()).body as { managementRevision: number })
				.managementRevision;

		// V1 targets reject the application kind; nothing is written.
		const v2WithApplication = await put("app-scope-v2-app", {
			schemaVersion: 2,
			availability: [{ kind: "application", applicationId: "app-active" }],
		});
		expect(v2WithApplication.status).toBe(400);

		// The application with the Owner's bare user ID stays a separate entry.
		const added = await put("app-scope-add", {
			schemaVersion: 5,
			availability: [
				{ kind: "user", userId: identities.owner.userId },
				{ kind: "application", applicationId: "app-active" },
				{ kind: "application", applicationId: "user-owner" },
			],
			expectedManagementRevision: await revision(),
		});
		expect(added.status).toBe(200);
		const addedProjection = AgentProjectionV2Schema.parse(await added.json());
		expect(addedProjection.configuration.availability).toEqual([
			{ kind: "user", userId: identities.owner.userId },
		]);
		expect(await rows()).toEqual([
			{ target_type: "application", target_id: "app-active" },
			{ target_type: "application", target_id: "user-owner" },
			{ target_type: "user", target_id: identities.owner.userId },
		]);
		expect(await scope()).toEqual({
			status: 200,
			cacheControl: "no-store",
			body: {
				schemaVersion: 1,
				agentId: "agent-app-scope",
				managementRevision: expect.any(Number),
				availability: [
					{ kind: "application", applicationId: "app-active" },
					{ kind: "application", applicationId: "user-owner" },
					{ kind: "user", userId: identities.owner.userId },
				],
			},
		});
		expect(await accessAudits()).toBe(1);

		// Missing and disabled applications are rejected the same way, writing nothing.
		const current = await revision();
		const missing = await put("app-scope-missing", {
			schemaVersion: 5,
			availability: [
				{ kind: "application", applicationId: "app-active" },
				{ kind: "application", applicationId: "app-missing" },
			],
			expectedManagementRevision: current,
		});
		const disabled = await put("app-scope-disabled", {
			schemaVersion: 5,
			availability: [
				{ kind: "application", applicationId: "app-active" },
				{ kind: "application", applicationId: "app-disabled" },
			],
			expectedManagementRevision: current,
		});
		expect(missing.status).toBe(disabled.status);
		expect(missing.status).toBe(409);
		const { traceId: _missingTrace, ...missingError } =
			(await missing.json()) as Record<string, unknown>;
		const { traceId: _disabledTrace, ...disabledError } =
			(await disabled.json()) as Record<string, unknown>;
		expect(missingError).toEqual(disabledError);
		expect(await accessAudits()).toBe(1);

		// A V2 people-only write keeps the application entries.
		expect(
			(
				await put("app-scope-v2-people", {
					schemaVersion: 2,
					availability: [{ kind: "organization", organizationId: "org-1" }],
				})
			).status,
		).toBe(200);
		expect(await rows()).toEqual([
			{ target_type: "application", target_id: "app-active" },
			{ target_type: "application", target_id: "user-owner" },
			{ target_type: "organization", target_id: "org-1" },
		]);

		// An existing entry stays without a recheck; V5 without it removes it.
		await database`update platform.platform_applications set status = 'disabled' where id = 'app-active'`;
		expect(
			(
				await put("app-scope-remove", {
					schemaVersion: 5,
					availability: [
						{ kind: "organization", organizationId: "org-1" },
						{ kind: "application", applicationId: "app-active" },
					],
					expectedManagementRevision: await revision(),
				})
			).status,
		).toBe(200);
		expect(await rows()).toEqual([
			{ target_type: "application", target_id: "app-active" },
			{ target_type: "organization", target_id: "org-1" },
		]);
		expect(await accessAudits()).toBe(3);

		// Another user cannot read or change the scope, and cannot tell it exists.
		const foreign = await scope("attacker");
		expect(foreign.status).toBe(404);
		expect(
			(
				await put(
					"app-scope-attacker",
					{
						schemaVersion: 5,
						availability: [],
						expectedManagementRevision: 0,
					},
					"attacker",
				)
			).status,
		).toBe(404);
		expect(
			(
				await app.request(
					"/api/v2/agents/agent-missing/configuration/availability",
					{ headers: requestHeaders("owner") },
				)
			).status,
		).toBe(404);
	});

	it("never replaces application entries from a stale whole scope (#4308 Review2 MUST)", async () => {
		await database`
			insert into platform.platform_applications
				(id, name, responsible_user_id, status, authorization_revision)
			values ('app-stale-1', 'Stale app 1', ${identities.owner.userId}, 'active', 'app-stale-1'),
				('app-stale-2', 'Stale app 2', ${identities.owner.userId}, 'active', 'app-stale-2')
			on conflict (id) do nothing
		`;
		expect(
			(
				await app.request("/api/v2/agent-applications", {
					method: "POST",
					headers: {
						...requestHeaders("owner", "create-app-stale"),
						"content-type": "application/json",
					},
					body: JSON.stringify({ ...applicationBody, name: "App stale" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(
					"/api/v2/admin/agent-applications/application-app-stale/decision",
					{
						method: "POST",
						headers: {
							...requestHeaders("admin", "approve-app-stale"),
							"content-type": "application/json",
						},
						body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
					},
				)
			).status,
		).toBe(200);
		const put = (key: string, body: object) =>
			app.request("/api/v2/agents/agent-app-stale/configuration", {
				method: "PUT",
				headers: {
					...requestHeaders("owner", key),
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});
		const readScope = async () =>
			(await (
				await app.request(
					"/api/v2/agents/agent-app-stale/configuration/availability",
					{ headers: requestHeaders("owner") },
				)
			).json()) as { managementRevision?: number };
		const applicationRows = () =>
			database<{ target_id: string }[]>`
				select target_id from platform.agent_availability
				where agent_id = 'agent-app-stale' and target_type::text = 'application'
				order by target_id
			`.then((rows) => rows.map(({ target_id }) => target_id));
		const owner = { kind: "user", userId: identities.owner.userId };

		// Tab A reads the whole scope before tab B adds two applications.
		const tabA = await readScope();
		const tabB = await readScope();
		expect(
			(
				await put("app-stale-b-add", {
					schemaVersion: 5,
					availability: [
						owner,
						{ kind: "application", applicationId: "app-stale-1" },
						{ kind: "application", applicationId: "app-stale-2" },
					],
					expectedManagementRevision: tabB.managementRevision,
				})
			).status,
		).toBe(200);
		expect(await applicationRows()).toEqual(["app-stale-1", "app-stale-2"]);

		// A only changes an environment value: its stale people-only whole scope
		// without a read revision never replaces B's applications.
		const staleWhole = await put("app-stale-a-whole", {
			schemaVersion: 5,
			availability: [owner],
			environment: [{ name: "LOG_LEVEL", value: "stale-whole" }],
			expectedManagementRevision: undefined,
		});
		expect(await applicationRows()).toEqual(["app-stale-1", "app-stale-2"]);
		expect(staleWhole.status).toBe(400);

		// The page now sends a people-only V2 save when applications were not edited.
		expect(
			(
				await put("app-stale-a-people", {
					schemaVersion: 2,
					availability: [owner],
					environment: [{ name: "LOG_LEVEL", value: "people-only" }],
				})
			).status,
		).toBe(200);
		expect(await applicationRows()).toEqual(["app-stale-1", "app-stale-2"]);

		// A real application edit bound to A's stale read conflicts and writes nothing.
		const staleEdit = await put("app-stale-a-edit", {
			schemaVersion: 5,
			availability: [
				owner,
				{ kind: "application", applicationId: "app-stale-1" },
			],
			expectedManagementRevision: tabA.managementRevision,
		});
		expect(staleEdit.status).toBe(409);
		expect(await applicationRows()).toEqual(["app-stale-1", "app-stale-2"]);

		// After rereading, the same edit is accepted.
		const fresh = await readScope();
		expect(
			(
				await put("app-stale-a-fresh", {
					schemaVersion: 5,
					availability: [
						owner,
						{ kind: "application", applicationId: "app-stale-1" },
					],
					expectedManagementRevision: fresh.managementRevision,
				})
			).status,
		).toBe(200);
		expect(await applicationRows()).toEqual(["app-stale-1"]);
	});

	it("never restores a removed person when the Web draft pairs an older Agent projection with a newer scope (#4308 PR-Agent mixed snapshot)", async () => {
		// A computed specifier keeps the Web module (and its "@" alias) out of this
		// package's type check; Vitest still runs the real builder.
		const webDraftModule = new URL(
			"../../web/src/features/agent-configuration/agent-configuration-draft.ts",
			import.meta.url,
		).pathname;
		const { buildAgentConfigurationRequest, configurationDraftFromAgent } =
			(await import(/* @vite-ignore */ webDraftModule)) as {
				configurationDraftFromAgent(
					agent: unknown,
					scope: unknown,
				): Record<string, unknown>;
				buildAgentConfigurationRequest(
					draft: Record<string, unknown>,
					agent: unknown,
				): object;
			};
		await database`
			insert into platform.platform_applications
				(id, name, responsible_user_id, status, authorization_revision)
			values ('app-mixed-1', 'Mixed app', ${identities.owner.userId}, 'active', 'app-mixed-1')
			on conflict (id) do nothing
		`;
		expect(
			(
				await app.request("/api/v2/agent-applications", {
					method: "POST",
					headers: {
						...requestHeaders("owner", "create-app-mixed"),
						"content-type": "application/json",
					},
					body: JSON.stringify({ ...applicationBody, name: "App mixed" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(
					"/api/v2/admin/agent-applications/application-app-mixed/decision",
					{
						method: "POST",
						headers: {
							...requestHeaders("admin", "approve-app-mixed"),
							"content-type": "application/json",
						},
						body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
					},
				)
			).status,
		).toBe(200);
		const put = (key: string, body: object) =>
			app.request("/api/v2/agents/agent-app-mixed/configuration", {
				method: "PUT",
				headers: {
					...requestHeaders("owner", key),
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});
		const owner = { kind: "user", userId: identities.owner.userId };
		const organization = { kind: "organization", organizationId: "org-1" };
		expect(
			(
				await put("app-mixed-people", {
					schemaVersion: 2,
					availability: [owner, organization],
				})
			).status,
		).toBe(200);
		// Tab A reads the Agent projection while org-1 is still in scope.
		const agentA = AgentProjectionV2Schema.parse(
			await (
				await app.request("/api/v2/agents/agent-app-mixed", {
					headers: requestHeaders("owner"),
				})
			).json(),
		);
		expect(agentA.configuration.availability).toContainEqual(organization);
		// Another Owner removes org-1.
		expect(
			(
				await put("app-mixed-remove", {
					schemaVersion: 2,
					availability: [owner],
				})
			).status,
		).toBe(200);
		// Tab A's whole scope read arrives after the removal, with the newer revision.
		const scopeA = await (
			await app.request(
				"/api/v2/agents/agent-app-mixed/configuration/availability",
				{ headers: requestHeaders("owner") },
			)
		).json();
		const draft = configurationDraftFromAgent(agentA, scopeA);
		const edited = { ...draft, applicationAvailabilityIds: "app-mixed-1" };
		const body = buildAgentConfigurationRequest(edited, agentA);
		expect((await put("app-mixed-save", body)).status).toBe(200);
		const rows = await database<{ target_type: string; target_id: string }[]>`
			select target_type::text, target_id from platform.agent_availability
			where agent_id = 'agent-app-mixed' order by target_type::text, target_id
		`.then((result) => result.map((row) => ({ ...row })));
		expect(rows).toEqual([
			{ target_type: "application", target_id: "app-mixed-1" },
			{ target_type: "user", target_id: identities.owner.userId },
		]);
	});

	it("projects current Owner status on the Agent detail without crossing Agent visibility (#2910)", async () => {
		for (const [owner, key, agentId] of [
			["owner", "owner-status", "agent-owner-status"],
			["attacker", "owner-status-other", "agent-owner-status-other"],
		] as const) {
			expect(
				(
					await app.request("/api/v2/agent-applications", {
						method: "POST",
						headers: {
							...requestHeaders(owner, `create-${key}`),
							"content-type": "application/json",
						},
						body: JSON.stringify({
							...applicationBody,
							name: `Owner status ${key}`,
						}),
					})
				).status,
			).toBe(201);
			expect(
				(
					await app.request(
						`/api/v2/admin/agent-applications/application-${key}/decision`,
						{
							method: "POST",
							headers: {
								...requestHeaders("admin", `approve-${key}`),
								"content-type": "application/json",
							},
							body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
						},
					)
				).status,
			).toBe(200);
			expect(
				(
					await app.request(`/api/v2/agents/${agentId}`, {
						headers: requestHeaders(owner),
					})
				).status,
			).toBe(200);
		}
		const detail = async (
			identity: keyof typeof identities,
			agentId = "agent-owner-status",
			headers: Record<string, string> = {},
		) =>
			app.request(`/api/v2/agents/${agentId}/detail`, {
				headers: { ...requestHeaders(identity), ...headers },
			});
		try {
			for (const [status, displayName] of [
				["active", "Owner"],
				["disabled", "Owner"],
				["departed", null],
				["unavailable", "Owner"],
			] as const) {
				ownerStatuses.set(identities.owner.userId, status);
				describedOwnerIds.length = 0;
				const response = await detail("owner");
				expect(response.status).toBe(200);
				expect(response.headers.get("cache-control")).toBe("no-store");
				const projection = AgentDetailProjectionV1Schema.parse(
					await response.json(),
				);
				expect(projection.agentId).toBe("agent-owner-status");
				expect(projection.configuration.owners).toEqual([
					{ userId: identities.owner.userId, displayName, status },
				]);
				// 只查询本 Agent 的 Owner，不读取其他 Agent 的 Owner 状态。
				expect(describedOwnerIds).toEqual([[identities.owner.userId]]);
				// 已发布的 V2 详情不变：仍是 strict V2 形状，Owner 不带状态字段。
				const v2 = await app.request("/api/v2/agents/agent-owner-status", {
					headers: requestHeaders("owner"),
				});
				expect(v2.status).toBe(200);
				const v2Projection = AgentProjectionV2Schema.parse(await v2.json());
				expect(v2Projection.configuration.owners).toEqual([
					{
						userId: identities.owner.userId,
						displayName: "Owner",
						roles: ["employee"],
					},
				]);
			}

			// 另一 Agent 只返回它自己的 Owner；本 Agent 的 Owner 状态不随之出现。
			ownerStatuses.set(identities.owner.userId, "disabled");
			describedOwnerIds.length = 0;
			const other = await detail("owner", "agent-owner-status-other");
			expect(other.status).toBe(200);
			const otherProjection = AgentDetailProjectionV1Schema.parse(
				await other.json(),
			);
			expect(otherProjection.configuration.owners).toEqual([
				{
					userId: identities.attacker.userId,
					displayName: "Attacker",
					status: "active",
				},
			]);
			expect(describedOwnerIds).toEqual([[identities.attacker.userId]]);
			expect(JSON.stringify(otherProjection)).not.toContain(
				identities.owner.userId,
			);

			// 不在可用范围的主体：与不存在的 Agent 同为 404，且不触发任何 Owner 状态读取。
			describedOwnerIds.length = 0;
			const invisible = await detail("attacker");
			const missing = await detail("attacker", "agent-missing");
			for (const response of [invisible, missing]) {
				expect(response.status).toBe(404);
				expect(response.headers.get("cache-control")).toBe("no-store");
			}
			const invisibleBody = PilotProtocolErrorV1Schema.parse(
				await invisible.json(),
			);
			const missingBody = PilotProtocolErrorV1Schema.parse(
				await missing.json(),
			);
			expect(invisibleBody.code).toBe("RESOURCE_UNAVAILABLE");
			expect({ ...invisibleBody, traceId: "" }).toEqual({
				...missingBody,
				traceId: "",
			});
			expect(JSON.stringify(invisibleBody)).not.toMatch(
				/user-owner|disabled|Owner/,
			);
			// 调用方提交的身份字段不能改变服务端解析的主体。
			const forged = await detail("attacker", "agent-owner-status", {
				"x-user-id": identities.owner.userId,
				"x-principal-id": identities.owner.userId,
			});
			expect(forged.status).toBe(404);
			expect(describedOwnerIds).toEqual([]);

			// 只接受浏览器会话：Bearer、查询参数与未认证请求都不返回 Owner 状态。
			const bearer = await detail("owner", "agent-owner-status", {
				Authorization: `Bearer papi_${"a".repeat(43)}`,
			});
			expect(bearer.status).toBe(401);
			const query = await app.request(
				"/api/v2/agents/agent-owner-status/detail?ownerId=user-attacker",
				{ headers: requestHeaders("owner") },
			);
			expect(query.status).toBe(400);
			const anonymous = await app.request(
				"/api/v2/agents/agent-owner-status/detail",
			);
			expect(anonymous.status).toBe(401);
			expect(describedOwnerIds).toEqual([]);
		} finally {
			ownerStatuses.clear();
			describedOwnerIds.length = 0;
		}
	});

	it("lets an administrator outside the use scope read and disable an Agent only through the administrator projection (#3033)", async () => {
		const key = "admin-out-of-scope";
		const agentId = `agent-${key}`;
		// Owner 申请、管理员批准；可用范围只有 org-1，管理员（org-admin）与 attacker（org-other）都不在范围内。
		expect(
			(
				await app.request("/api/v2/agent-applications", {
					method: "POST",
					headers: {
						...requestHeaders("owner", `create-${key}`),
						"content-type": "application/json",
					},
					body: JSON.stringify({ ...applicationBody, name: "Out of scope" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(
					`/api/v2/admin/agent-applications/application-${key}/decision`,
					{
						method: "POST",
						headers: {
							...requestHeaders("admin", `approve-${key}`),
							"content-type": "application/json",
						},
						body: JSON.stringify({ schemaVersion: 1, decision: "approve" }),
					},
				)
			).status,
		).toBe(200);
		const created = await managementQuery.getAgent(
			{ kind: "administrator" },
			agentId,
		);
		if (!created) throw new Error("Missing fixture aggregate");
		expect(
			(
				await managementUseCase.recordWorkloadObservation({
					schemaVersion: 1,
					observationId: `observation-${key}`,
					agentId,
					expectedRevision: created.management.revision,
					workloadRevision: created.management.workloadRevision,
					fence: created.management.fence,
					requestId: `request-${key}`,
					traceId: `trace-${key}`,
					observation: "creation_succeeded",
				})
			).outcome,
		).toBe("accepted");
		const read = (
			identity: keyof typeof identities,
			path: string,
			headers: Record<string, string> = {},
		) =>
			app.request(path, {
				headers: { ...requestHeaders(identity), ...headers },
			});
		const lifecycle = (
			identity: keyof typeof identities,
			command: "disable" | "restart",
			idempotencyKey: string,
			headers: Record<string, string> = {},
		) =>
			app.request(`/api/v2/agents/${agentId}/lifecycle`, {
				method: "POST",
				headers: {
					...requestHeaders(identity, idempotencyKey),
					"content-type": "application/json",
					...headers,
				},
				body: JSON.stringify({ schemaVersion: 1, command }),
			});
		const forgedAdministrator = {
			"x-user-id": identities.admin.userId,
			"x-principal-id": identities.admin.userId,
			"x-role": "system_admin",
			"x-roles": "system_admin",
		};

		// 普通读取不扩大：管理员与跨组织员工都看不到，结果与不存在的 Agent 相同。
		const missing = await read("attacker", "/api/v2/agents/agent-missing");
		expect(missing.status).toBe(404);
		const missingBody = PilotProtocolErrorV1Schema.parse(await missing.json());
		for (const identity of ["admin", "attacker"] as const) {
			const hidden = await read(identity, `/api/v2/agents/${agentId}`);
			expect(hidden.status).toBe(404);
			expect({
				...PilotProtocolErrorV1Schema.parse(await hidden.json()),
				traceId: "",
			}).toEqual({ ...missingBody, traceId: "" });
		}

		// 管理员投影：与 Owner 的普通读取是同一个服务端投影，Owner 字段不由调用方提供。
		const administrator = await read(
			"admin",
			`/api/v2/admin/agents/${agentId}`,
		);
		expect(administrator.status).toBe(200);
		expect(administrator.headers.get("cache-control")).toBe("no-store");
		const projected = AgentProjectionV2Schema.parse(await administrator.json());
		expect(projected).toMatchObject({
			agentId,
			name: "Out of scope",
			managementStatus: "available",
			serviceAvailability: "ready",
			configuration: {
				owners: [
					{
						userId: identities.owner.userId,
						displayName: identities.owner.displayName,
						roles: identities.owner.roles,
					},
				],
				availability: [{ kind: "organization", organizationId: "org-1" }],
			},
		});
		const ownerRead = await read("owner", `/api/v2/agents/${agentId}`);
		expect(ownerRead.status).toBe(200);
		const ownerProjection = AgentProjectionV2Schema.parse(
			await ownerRead.json(),
		);
		expect(ownerProjection.managementRevision).toBeGreaterThanOrEqual(0);
		// 管理修订号只投影给当前 Owner；管理员入口的投影不带这个字段。
		expect(projected).not.toHaveProperty("managementRevision");
		delete ownerProjection.managementRevision;
		expect(projected).toEqual(ownerProjection);
		expect(
			(await read("admin", "/api/v2/admin/agents/agent-missing")).status,
		).toBe(404);

		// 非管理员（Owner 本人、跨组织员工，含伪造身份头）调不了管理员入口；只接受浏览器会话。
		for (const [identity, headers] of [
			["owner", {}],
			["attacker", {}],
			["attacker", forgedAdministrator],
		] as const) {
			const denied = await read(
				identity,
				`/api/v2/admin/agents/${agentId}`,
				headers,
			);
			expect(denied.status).toBe(403);
			const body = PilotProtocolErrorV1Schema.parse(await denied.json());
			expect(body.code).toBe("RESOURCE_UNAVAILABLE");
			expect(JSON.stringify(body)).not.toMatch(/Out of scope|user-owner/);
		}
		expect(
			(
				await read("admin", `/api/v2/admin/agents/${agentId}`, {
					Authorization: `Bearer papi_${"a".repeat(43)}`,
				})
			).status,
		).toBe(401);
		expect(
			(
				await read(
					"admin",
					`/api/v2/admin/agents/${agentId}?scope=administrator`,
				)
			).status,
		).toBe(400);
		expect((await app.request(`/api/v2/admin/agents/${agentId}`)).status).toBe(
			401,
		);

		// 跨组织员工即使伪造管理员身份头也不能停用。
		const attackerDisable = await lifecycle(
			"attacker",
			"disable",
			`disable-attacker-${key}`,
			forgedAdministrator,
		);
		expect(attackerDisable.status).toBe(404);
		expect(
			PilotProtocolErrorV1Schema.parse(await attackerDisable.json()).code,
		).toBe("RESOURCE_UNAVAILABLE");
		expect(
			(await managementQuery.getAgent({ kind: "administrator" }, agentId))
				?.management.status,
		).toBe("available");

		// 不在使用范围内的管理员停用成功，管理员投影回读为已停用。
		expect((await lifecycle("admin", "disable", `disable-${key}`)).status).toBe(
			202,
		);
		const disabled = await read("admin", `/api/v2/admin/agents/${agentId}`);
		expect(disabled.status).toBe(200);
		expect(AgentProjectionV2Schema.parse(await disabled.json())).toMatchObject({
			agentId,
			managementStatus: "disabled",
			serviceAvailability: null,
		});
		// Owner 不能恢复被管理员停用的 Agent（PRD §6.3）：重启按状态冲突拒绝（409）。
		const ownerRestart = await lifecycle(
			"owner",
			"restart",
			`restart-owner-${key}`,
		);
		expect(ownerRestart.status).toBe(409);
		expect(
			PilotProtocolErrorV1Schema.parse(await ownerRestart.json()).code,
		).toBe("INVALID_REQUEST");
		expect(
			(await managementQuery.getAgent({ kind: "administrator" }, agentId))
				?.management.status,
		).toBe("disabled");
	}, 30_000);

	it("reads cross-Owner administrator pages over real HTTP and the generated SDK without writes or expanded employee access", async () => {
		for (const resource of administratorReadResources) {
			const created = await app.request("/api/v2/agent-applications", {
				method: "POST",
				headers: {
					...requestHeaders(resource.owner, resource.idempotencyKey),
					"content-type": "application/json",
				},
				body: JSON.stringify({
					...applicationBody,
					name: `Read fixture ${resource.status}`,
					availability:
						resource.status === "available"
							? [{ kind: "organization", organizationId: "org-1" }]
							: [],
				}),
			});
			expect(created.status).toBe(201);
			if (resource.status === "pending_approval") continue;
			const decision = await app.request(
				`/api/v2/admin/agent-applications/${resource.applicationId}/decision`,
				{
					method: "POST",
					headers: {
						...requestHeaders("admin", `decision-${resource.idempotencyKey}`),
						"content-type": "application/json",
					},
					body: JSON.stringify(
						resource.status === "rejected"
							? {
									schemaVersion: 1,
									decision: "reject",
									reason: "Controlled fixture rejection",
								}
							: { schemaVersion: 1, decision: "approve" },
					),
				},
			);
			expect(decision.status).toBe(200);
			if (resource.status === "creating" || resource.status === "rejected")
				continue;
			const state = (
				await managementQuery.getAgent(
					{ kind: "administrator" },
					resource.agentId,
				)
			)?.management;
			expect(state).toBeDefined();
			if (!state) throw new Error("Missing fixture aggregate");
			// Controlled workload observations through real Core/Store, without a real Worker or external service.
			const observation = {
				schemaVersion: 1 as const,
				observationId: `observation-${resource.idempotencyKey}`,
				agentId: resource.agentId,
				expectedRevision: state.revision,
				workloadRevision: state.workloadRevision,
				fence: state.fence,
				requestId: `request-${resource.idempotencyKey}`,
				traceId: `trace-${resource.idempotencyKey}`,
			};
			expect(
				(
					await managementUseCase.recordWorkloadObservation(
						resource.status === "creation_failed"
							? {
									...observation,
									observation: "creation_failed",
									failureCode: "creation_not_ready",
								}
							: { ...observation, observation: "creation_succeeded" },
					)
				).outcome,
			).toBe("accepted");
			if (resource.status === "stopped" || resource.status === "disabled") {
				const response = await app.request(
					`/api/v2/agents/${resource.agentId}/lifecycle`,
					{
						method: "POST",
						headers: {
							...requestHeaders(
								resource.status === "disabled" ? "admin" : resource.owner,
								`lifecycle-${resource.idempotencyKey}`,
							),
							"content-type": "application/json",
						},
						body: JSON.stringify({
							schemaVersion: 1,
							command: resource.status === "disabled" ? "disable" : "stop",
						}),
					},
				);
				expect(response.status).toBe(202);
			}
		}

		if (!testDatabase) throw new Error("Missing PostgreSQL fixture");
		const sql = postgres(testDatabase.databaseUrl, { max: 1 });
		const snapshot = async () => {
			const tables = [
				"agents",
				"agent_applications",
				"agent_configuration_revisions",
				"agent_owners",
				"agent_availability",
				"agent_management_history",
				"outbox_items",
				"audit_events",
				"idempotency_records",
			];
			const rows = [];
			for (const table of tables)
				rows.push(
					await sql.unsafe(
						`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]'::jsonb) as rows from platform.${table} t`,
					),
				);
			return rows;
		};
		const before = await snapshot();
		const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
		try {
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing loopback listener");
			const baseUrl = `http://127.0.0.1:${address.port}`;
			const { createClient } = await import(
				new URL(
					"../../web/src/pilot/generated-v2/client/index.ts",
					import.meta.url,
				).href
			);
			const { listAdminAgentsV2, listAgentsV2 } = await import(
				new URL("../../web/src/pilot/generated-v2/index.ts", import.meta.url)
					.href
			);
			const client = createClient({
				baseUrl,
				headers: { Cookie: "test-browser-session=admin" },
			});
			const items: ReturnType<typeof AgentProjectionV2Schema.parse>[] = [];
			let cursor: string | null = "zz-admin-read-";
			const cursors: (string | null)[] = [];
			do {
				const result: {
					response: Response;
					error?: unknown;
					data?: { items: unknown[]; nextCursor: string | null };
				} = await listAdminAgentsV2({
					client,
					query: { limit: 2, cursor },
				});
				expect(result.response.status).toBe(200);
				expect(result.error).toBeUndefined();
				if (!result.data) throw new Error("Missing administrator page");
				expect(result.data.items.length).toBeLessThanOrEqual(2);
				items.push(
					...result.data.items.map((item: unknown) =>
						AgentProjectionV2Schema.parse(item),
					),
				);
				cursor = result.data.nextCursor;
				expect(cursors).not.toContain(cursor);
				cursors.push(cursor);
			} while (cursor !== null);
			expect(cursors).toEqual(["zz-admin-read-1", "zz-admin-read-3", null]);
			expect(items.map(({ agentId }) => agentId)).toEqual(
				administratorReadResources.slice(0, 5).map(({ agentId }) => agentId),
			);
			expect(new Set(items.map(({ agentId }) => agentId)).size).toBe(5);
			for (const [index, item] of items.entries()) {
				const resource = administratorReadResources[index];
				if (!resource) throw new Error("Missing expected fixture");
				expect(item).toMatchObject({
					name: `Read fixture ${resource.status}`,
					source: applicationBody.source,
					managementStatus: resource.status,
					serviceAvailability: resource.status === "available" ? "ready" : null,
					configuration: {
						owners: [
							{
								userId: identities[resource.owner].userId,
								displayName: identities[resource.owner].displayName,
								roles: identities[resource.owner].roles,
							},
						],
					},
				});
				expect(item).not.toHaveProperty("applicant");
				expect(item).not.toHaveProperty("operations");
				expect(item.configuration).not.toHaveProperty("actions");
			}
			expect(JSON.stringify(items)).not.toMatch(
				/imageDigest|admissionRevision|authorizationRevision|secretId|fixture-api-credential|private-identity-dependency-detail/,
			);

			const ownerClient = createClient({
				baseUrl,
				headers: { Cookie: "test-browser-session=owner" },
			});
			for (const [scope, expectedIds] of [
				[undefined, [0, 1, 2, 4]],
				["owner", [0, 2, 4]],
			] as const) {
				const result = await listAgentsV2({
					client: ownerClient,
					query: {
						limit: 100,
						cursor: "zz-admin-read-",
						...(scope ? { scope } : {}),
					},
				});
				expect(result.response.status).toBe(200);
				expect(
					result.data.items.map(({ agentId }: { agentId: string }) => agentId),
				).toEqual(expectedIds.map((index) => `zz-admin-read-${index}`));
			}
			const ordinaryAdmin = await listAgentsV2({
				client,
				query: { limit: 100, cursor: "zz-admin-read-" },
			});
			expect(ordinaryAdmin.response.status).toBe(200);
			expect(ordinaryAdmin.data.items).toEqual([]);
			for (const intent of ["discover", "manage", "use"] as const) {
				expect(
					await managementUseCase.resolveAgentAccess(
						{ schemaVersion: 1, agentId: "zz-admin-read-1", intent },
						{
							schemaVersion: 1,
							userId: identities.admin.userId,
							accountStatus: "active",
							organizationIds: identities.admin.organizationIds,
							isAdministrator: true,
						},
					),
				).toEqual({ outcome: "denied" });
			}

			const listQueries = vi.spyOn(managementQuery, "listAgents");
			for (const [query, headers, status, code] of [
				[
					"",
					{
						Cookie: "test-browser-session=owner",
						"x-user-id": "user-admin",
						"x-role": "system_admin",
					},
					403,
					"RESOURCE_UNAVAILABLE",
				],
				[
					"",
					{ Cookie: "test-browser-session=disabled" },
					403,
					"AUTHORIZATION_REVOKED",
				],
				["", {}, 401, "AUTHENTICATION_REQUIRED"],
				[
					"",
					{ Authorization: "Bearer fixture-api-credential" },
					401,
					"AUTHENTICATION_REQUIRED",
				],
				[
					"",
					{
						Cookie: "test-browser-session=admin",
						Authorization: "Bearer fixture-api-credential",
					},
					401,
					"AUTHENTICATION_REQUIRED",
				],
				[
					"?scope=administrator",
					{ Cookie: "test-browser-session=admin" },
					400,
					"INVALID_REQUEST",
				],
				[
					"?userId=user-admin",
					{ Cookie: "test-browser-session=admin" },
					400,
					"INVALID_REQUEST",
				],
				[
					"?role=system_admin",
					{ Cookie: "test-browser-session=admin" },
					400,
					"INVALID_REQUEST",
				],
			] as const) {
				const response = await fetch(`${baseUrl}/api/v2/admin/agents${query}`, {
					headers,
				});
				expect(response.status).toBe(status);
				expect(
					PilotProtocolErrorV1Schema.parse(await response.json()).code,
				).toBe(code);
			}
			currentBrowserAdmin = identities.owner;
			const revokedRole = await listAdminAgentsV2({ client });
			expect(revokedRole.response.status).toBe(403);
			expect(revokedRole.error.code).toBe("RESOURCE_UNAVAILABLE");
			currentBrowserAdmin = identities.admin;
			identityDependencyFails = true;
			const identityFailure = await listAdminAgentsV2({ client });
			expect(identityFailure.response.status).toBe(503);
			expect(identityFailure.error.code).toBe("DEPENDENCY_UNAVAILABLE");
			expect(JSON.stringify(identityFailure.error)).not.toContain(
				"private-identity-dependency-detail",
			);
			identityDependencyFails = false;
			expect(listQueries).not.toHaveBeenCalled();
			// Closing the real Store connection exercises a PostgreSQL dependency failure.
			await managementQuery.close();
			const queryFailure = await listAdminAgentsV2({ client });
			expect(queryFailure.response.status).toBe(503);
			expect(queryFailure.error.code).toBe("DEPENDENCY_UNAVAILABLE");
			expect(
				PilotProtocolErrorV1Schema.safeParse(queryFailure.error).success,
			).toBe(true);
			expect(JSON.stringify(queryFailure.error)).not.toMatch(
				/postgres|password|databaseUrl/,
			);
			expect(await snapshot()).toEqual(before);
		} finally {
			identityDependencyFails = false;
			currentBrowserAdmin = identities.admin;
			vi.restoreAllMocks();
			await new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
			await sql.end();
		}
	}, 60_000);
});
