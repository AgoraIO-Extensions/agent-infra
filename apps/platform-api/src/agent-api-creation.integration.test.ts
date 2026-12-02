import { createHash, generateKeyPairSync } from "node:crypto";
import {
	AgentApiCreationResponseV1Schema,
	ScopedPlatformAuditPageV1Schema,
	ScopedPlatformAuditProjectionV1Schema,
} from "@agent-infra/contracts/pilot";
import type { AgentDefaultRelayKeyBindingV1 } from "@agent-infra/platform-core";
import { createRelayKeyEncryptorV1 } from "@agent-infra/secret-store";
import { serve } from "@hono/node-server";
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { applicationFoundationAdmissionDependenciesV1 } from "../../../packages/platform-core/src/application-foundation.conformance.js";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import {
	createClient,
	createConfig,
} from "../../web/src/pilot/generated-v2/client/index.js";
import { createAgentApiV1 } from "../../web/src/pilot/generated-v2/sdk.gen.js";
import { createPlatformApp } from "./app.js";
import {
	assemblePlatformApi,
	type PlatformApiAssembly,
	type PlatformApiAssemblyInput,
} from "./assembly.js";

let database: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
let assembly: PlatformApiAssembly;
let server: ReturnType<typeof serve>;
let origin: string;
const material = {
	application: `papi_${"A".repeat(43)}`,
	user: `papi_${"U".repeat(43)}`,
};
const modelConfiguration = {
	options: [
		{
			optionId: "model",
			endpointId: "relay",
			modelId: "model-a",
			reasoningLevels: ["low"],
		},
	],
	defaultOptionId: "model",
	defaultReasoningLevel: "low",
};
const body = {
	schemaVersion: 3 as const,
	name: "API Agent",
	description: "Controlled HTTP transaction test",
	source: { kind: "standard" as const, templateId: "template_01" },
	coOwnerIds: [],
	availability: [],
	environment: [],
	secrets: [],
	defaultRelayKey: "controlled-private-default-key",
	modelConfiguration,
};
const resolveUser = vi.fn(async (userId: string) => ({
	schemaVersion: 1,
	userId,
	accountStatus: "active",
	organizationIds: [],
	authorizationRevision: "user-1",
}));
const admissions = applicationFoundationAdmissionDependenciesV1();
const imageAdmission = vi.fn(admissions.imageAdmission.admitImage);
const candidates = vi.fn(async () => modelConfiguration.options);
const verify = vi.fn(async () => {});
const encrypt =
	vi.fn<
		(binding: AgentDefaultRelayKeyBindingV1, plaintext: string) => unknown
	>();
const unused = async (): Promise<never> => {
	throw new Error("Unused browser dependency");
};

async function start(
	registration: Pick<
		PlatformApiAssemblyInput,
		"connectionConsumerRegistration" | "connectionRegistrationOwnerRead"
	> = {},
) {
	assembly = assemblePlatformApi({
		databaseUrl: database.databaseUrl,
		...registration,
		connectionAssociation: {},
		taskAdmissionPolicy: {
			maximumWaitingTasksPerAgent: 2,
			waitingTimeoutMs: 30_000,
		},
		identity: {
			resolve: async (request) => {
				const session = request.headers.get("Cookie");
				if (session !== "session=admin" && session !== "session=owner")
					return null;
				const userId =
					session === "session=admin" ? "administrator" : "human-owner";
				return {
					schemaVersion: 1,
					userId,
					displayName: userId,
					accountStatus: "active",
					organizationIds: [],
					roles: session === "session=admin" ? ["system_admin"] : ["employee"],
					authorizationRevision: "user-1",
				};
			},
			hydrateUsers: async () => [],
			resolveUser,
		},
		agentApiCreation: {
			allowedPrincipals: [
				{ kind: "application", id: "same-id" },
				{ kind: "user", id: "same-id" },
			],
			loadAuthorityContext: async () => ({
				schemaVersion: 1,
				users: [
					{ userId: "same-id", accountStatus: "active" },
					{ userId: "human-owner", accountStatus: "active" },
				],
				organizationIds: [],
			}),
			defaultRelayKey: {
				confirmUsage: async () => "authorized",
				candidates,
				verify,
				encrypt,
			},
		},
		admissions: {
			...admissions,
			imageAdmission: { admitImage: imageAdmission },
			keylessModelAdmission: {
				admitModels: async ({ requested }) =>
					requested ? { ...requested, catalogRevision: "catalog-1" } : null,
			},
		},
		allocateApplicationIds: unused,
		prepareApplicationSecrets: unused,
		prepareConfigurationSecrets: unused,
		presentAgent: unused,
	});
	const app = createPlatformApp(assembly.dependencies);
	await new Promise<void>((resolve) => {
		server = serve(
			{ fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
			(address) => {
				origin = `http://127.0.0.1:${address.port}`;
				resolve();
			},
		);
	});
}
async function stop() {
	if (server)
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
			if ("closeIdleConnections" in server) server.closeIdleConnections();
		});
	await assembly?.close();
}
beforeAll(async () => {
	database = await startPostgresTestDatabase("agent-api-creation");
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	sql = postgres(database.databaseUrl, { max: 3, onnotice: () => {} });
	const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
	const der = publicKey.export({ format: "der", type: "spki" });
	const encryptor = createRelayKeyEncryptorV1({
		encryptionKeys: {
			schemaVersion: 1,
			activeWrappingKeyVersion: "test-key",
			keys: [
				{
					schemaVersion: 1,
					keyVersion: "test-key",
					wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
					publicKeySpkiDerBase64: der.toString("base64"),
					publicKeyFingerprint: createHash("sha256").update(der).digest("hex"),
					rsaModulusBits: 3072,
					status: "active",
				},
			],
		},
	});
	encrypt.mockImplementation((binding, plaintext) =>
		encryptor.encrypt({ ...binding, plaintext }),
	);
	await start();
}, 120_000);
beforeEach(async () => {
	resolveUser.mockClear();
	imageAdmission
		.mockReset()
		.mockImplementation(admissions.imageAdmission.admitImage);
	candidates.mockReset().mockResolvedValue(modelConfiguration.options);
	verify.mockReset().mockResolvedValue(undefined);
	encrypt.mockClear();
	await sql`truncate platform.agents, platform.platform_applications, platform.platform_api_credentials, platform.platform_user_disables, platform.relay_key_subjects, platform.relay_key_versions, platform.audit_events, platform.outbox_items, platform.idempotency_records cascade`;
	await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision) values('same-id','Robot','human-owner','app-1')`;
	for (const [kind, token] of Object.entries(material))
		await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes) values(${kind},${kind},'same-id',${createHash("sha256").update(token).digest("hex")},'["agent:create","agent:read","agent:manage"]'::jsonb)`;
});
afterEach(async () => {
	await sql`drop trigger if exists creation_fault on platform.audit_events`;
	await sql`drop function if exists platform.creation_fault()`;
});
afterAll(async () => {
	await stop();
	await sql?.end();
	await database?.stop();
});
async function request(
	key = "same-key",
	token = material.application,
	value: unknown = body,
) {
	return fetch(`${origin}/api/v2/agents`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Idempotency-Key": key,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(value),
	});
}
async function effects() {
	return (
		await sql`select (select count(*)::int from platform.agents) agents, (select count(*)::int from platform.agent_principal_grants) grants, (select count(*)::int from platform.relay_key_versions) keys, (select count(*)::int from platform.outbox_items) outbox, (select count(*)::int from platform.idempotency_records) idempotency`
	)[0];
}

describe("Agent creation through formal HTTP/Core/PostgreSQL with controlled admission", () => {
	it("keeps existing registration readable and new Owner intents disabled during the read-only stage", async () => {
		await stop();
		const policy = {
			schemaVersion: 1 as const,
			sourceNamespace: "controlled-api-platform",
			revision: "policy-1",
			callbackUrl: "https://platform.example.test/connection/callback",
			resource: "https://connection.example.test/mcp",
			scope: "mcp:tools",
		};
		await start({ connectionConsumerRegistration: policy });
		try {
			const first = await request("dynamic-a");
			expect(first.status).toBe(201);
			expect((await request("dynamic-a")).status).toBe(200);
			const created = AgentApiCreationResponseV1Schema.parse(
				await first.json(),
			);
			const url = (id: string) =>
				`${origin}/api/v2/agents/${id}/connection-association`;
			const ownerHeaders = {
				Cookie: "session=owner",
				"Content-Type": "application/json",
				"x-platform-csrf": "1",
			};
			const enable = (id: string) =>
				fetch(url(id), {
					method: "PUT",
					headers: { ...ownerHeaders, Origin: origin },
					body: JSON.stringify({ schemaVersion: 1, mode: "automatic" }),
				});
			const second = await request("dynamic-b");
			expect(second.status).toBe(201);
			const other = AgentApiCreationResponseV1Schema.parse(await second.json());
			// Connection is an on-demand capability: a configured policy alone creates no intent.
			expect(
				await sql`select agent_id from platform.connection_consumer_registrations`,
			).toEqual([]);
			expect(
				await sql`select operation, count(*)::int count from platform.outbox_items group by operation order by operation`,
			).toEqual([{ operation: "agent.workload.reconcile.v1", count: 2 }]);
			expect(await (await enable(created.agentId)).json()).toMatchObject({
				status: "processing",
				automaticRegistrationAvailable: true,
			});
			await stop();
			const token = `conn_platform_owner_${"a".repeat(43)}`;
			await start({
				connectionRegistrationOwnerRead: {
					credentialHash: createHash("sha256").update(token).digest("hex"),
					directorySource: "directory",
					readOnlyPolicy: policy,
					readIdentity: async (userId) => ({
						userId,
						accountStatus: "active",
						wechatUserId: "fixture-owner",
						email: "owner@example.test",
						revision: "one",
						expiresAt: Date.now() + 60_000,
					}),
				},
			});
			const readOwner = (id: string) =>
				fetch(
					`${origin}/api/internal/connection-registration/v1/owners/${policy.sourceNamespace}/${id}?purpose=create`,
					{ headers: { Authorization: `Bearer ${token}` } },
				);
			expect(await (await readOwner(created.agentId)).json()).toMatchObject({
				platformAgentId: created.agentId,
				platformOwnerId: "human-owner",
				policyRevision: policy.revision,
			});
			expect((await readOwner(other.agentId)).status).toBe(404);
			expect(
				await (
					await fetch(url(other.agentId), { headers: ownerHeaders })
				).json(),
			).toMatchObject({
				status: "not_enabled",
				automaticRegistrationAvailable: false,
			});
			const denied = await enable(other.agentId);
			expect(denied.status).toBe(409);
			expect(await denied.json()).toMatchObject({ code: "ACTION_UNAVAILABLE" });
			expect((await request("dynamic-c")).status).toBe(201);
			expect(
				await sql`select agent_id, status from platform.connection_consumer_registrations`,
			).toEqual([{ agent_id: created.agentId, status: "pending" }]);
			expect(
				await sql`select scope_id from platform.outbox_items where operation = 'agent.connection.consumer.register.v1'`,
			).toEqual([{ scope_id: created.agentId }]);
		} finally {
			await stop();
			await start();
		}
	});
	it("reads real creation, replay, refusal and default Key facts through existing administrator audit routes", async () => {
		const first = await request();
		expect(first.status).toBe(201);
		const created = AgentApiCreationResponseV1Schema.parse(await first.json());
		expect((await request()).status).toBe(200);
		expect(
			(
				await request("same-key", material.application, {
					...body,
					name: "conflict",
				})
			).status,
		).toBe(409);
		const pageResponse = await fetch(`${origin}/api/v3/admin/audit?limit=100`, {
			headers: { Cookie: "session=admin" },
		});
		expect(pageResponse.status).toBe(200);
		const page = ScopedPlatformAuditPageV1Schema.parse(
			await pageResponse.json(),
		);
		for (const action of [
			"api.agent.create.accepted",
			"api.agent.create.replayed",
			"api.agent.create.refused",
			"relay_key.agent_default.replace",
		]) {
			const original = page.items.find((item) => item.action === action);
			if (!original) throw new Error(`Missing creation audit: ${action}`);
			expect(original.actor).toEqual({
				kind: "application",
				actorId: "same-id",
			});
			expect(original.subject).toEqual({
				kind: "agent",
				subjectId: created.agentId,
			});
			expect(original.result).toBe(
				action.endsWith("refused") ? "rejected" : "succeeded",
			);
			const filtered = await fetch(
				`${origin}/api/v3/admin/audit?action=${action}`,
				{ headers: { Cookie: "session=admin" } },
			);
			expect(filtered.status).toBe(200);
			const filteredPage = ScopedPlatformAuditPageV1Schema.parse(
				await filtered.json(),
			);
			expect(filteredPage.items).toHaveLength(1);
			expect(filteredPage.items[0]?.auditId).toBe(original.auditId);
			const detail = await fetch(
				`${origin}/api/v3/admin/audit/${original.auditId}`,
				{ headers: { Cookie: "session=admin" } },
			);
			expect(detail.status).toBe(200);
			expect(
				ScopedPlatformAuditProjectionV1Schema.parse(await detail.json()),
			).toEqual(original);
		}
		for (const value of [
			body.defaultRelayKey,
			material.application,
			material.user,
		])
			expect(JSON.stringify(page)).not.toContain(value);
		const refused = page.items.find(
			(item) => item.action === "api.agent.create.refused",
		);
		if (!refused) throw new Error("Missing refusal audit");
		for (const headers of [
			{ Cookie: "session=owner" },
			{ Authorization: `Bearer ${material.application}` },
			{ Authorization: `Bearer ${material.user}` },
		]) {
			const deniedStatus = "Cookie" in headers ? 404 : 401;
			const list = await fetch(`${origin}/api/v3/admin/audit`, { headers });
			expect(list.status).toBe(deniedStatus);
			const detail = await fetch(
				`${origin}/api/v3/admin/audit/${refused.auditId}`,
				{ headers },
			);
			expect(detail.status).toBe(deniedStatus);
			expect(await detail.text()).not.toContain(created.agentId);
		}
		await sql`update platform.platform_api_credentials set scopes='["agent:create","agent:manage","agent:read","agent:use"]'::jsonb`;
		for (const token of [material.user, material.application]) {
			const own = await fetch(`${origin}/api/v1/audit`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(own.status).toBe(200);
			expect(
				ScopedPlatformAuditPageV1Schema.parse(await own.json()).items,
			).toEqual([]);
			const detail = await fetch(`${origin}/api/v1/audit/${refused.auditId}`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(detail.status).toBe(404);
		}
	});
	it("uses the generated client to persist application creator, human Owner, independent grants and ciphertext", async () => {
		const client = createClient(
			createConfig({ baseUrl: origin, auth: material.application }),
		);
		const response = await createAgentApiV1({
			client,
			body,
			headers: { "Idempotency-Key": "client-create" },
		});
		expect(response.response?.status).toBe(201);
		const result = AgentApiCreationResponseV1Schema.parse(response.data);
		expect(result).toMatchObject({
			status: "creating",
			revision: 1,
			replayed: false,
		});
		expect(
			await sql`select creation_channel,creator_principal_type,creator_principal_id,applicant_id,approval_revision from platform.agent_applications`,
		).toEqual([
			{
				creation_channel: "api",
				creator_principal_type: "application",
				creator_principal_id: "same-id",
				applicant_id: "human-owner",
				approval_revision: null,
			},
		]);
		expect(await sql`select owner_id from platform.agent_owners`).toEqual([
			{ owner_id: "human-owner" },
		]);
		const grants =
			await sql`select principal_type,principal_id,grant_type,authorization_revision from platform.agent_principal_grants order by grant_type`;
		expect(grants.map((row) => row.grant_type)).toEqual(["manage", "use"]);
		expect(
			grants.every(
				(row) =>
					row.principal_type === "application" &&
					row.principal_id === "same-id",
			),
		).toBe(true);
		expect(grants[0]?.authorization_revision).not.toBe(
			grants[1]?.authorization_revision,
		);
		expect(await effects()).toEqual({
			agents: 1,
			grants: 2,
			keys: 1,
			outbox: 1,
			idempotency: 1,
		});
		const audit =
			await sql`select action,actor_type,actor_id from platform.audit_events order by action`;
		expect(audit).toEqual([
			{
				action: "api.agent.create.accepted",
				actor_type: "application",
				actor_id: "same-id",
			},
			{
				action: "relay_key.agent_default.replace",
				actor_type: "application",
				actor_id: "same-id",
			},
		]);
		expect(
			JSON.stringify(
				await sql`select * from platform.agent_configuration_revisions`,
			),
		).not.toContain("credential");
		for (const rows of [
			await sql`select * from platform.relay_key_versions`,
			await sql`select * from platform.audit_events`,
			await sql`select * from platform.idempotency_records`,
			response.data,
		]) {
			expect(JSON.stringify(rows)).not.toContain(body.defaultRelayKey);
			expect(JSON.stringify(rows)).not.toContain(material.application);
		}
	});
	it("serializes concurrent requests, survives pool restart and rejects a conflicting digest", async () => {
		const requests = await Promise.all([request(), request()]);
		expect(requests.map((response) => response.status).toSorted()).toEqual([
			200, 201,
		]);
		const results = await Promise.all(
			requests.map(async (response) =>
				AgentApiCreationResponseV1Schema.parse(await response.json()),
			),
		);
		expect(results[0]?.agentId).toBe(results[1]?.agentId);
		await stop();
		await start();
		const replay = await request();
		expect(replay.status).toBe(200);
		expect(await replay.json()).toMatchObject({
			agentId: results[0]?.agentId,
			replayed: true,
		});
		expect(
			(
				await request("same-key", material.application, {
					...body,
					name: "different",
				})
			).status,
		).toBe(409);
		expect(await effects()).toEqual({
			agents: 1,
			grants: 2,
			keys: 1,
			outbox: 1,
			idempotency: 1,
		});
	});
	it("separates personal and application principals with the same bare ID and lets one app create multiple Agents", async () => {
		const responses = await Promise.all([
			request(),
			request("same-key", material.user),
			request("second-agent"),
		]);
		const results = await Promise.all(
			responses.map(async (response) => {
				expect(response.status).toBe(201);
				return AgentApiCreationResponseV1Schema.parse(await response.json());
			}),
		);
		expect(new Set(results.map((result) => result.agentId)).size).toBe(3);
		expect(
			await sql`select applicant_id,creator_principal_type from platform.agent_applications where creator_principal_type='user'`,
		).toEqual([{ applicant_id: "same-id", creator_principal_type: "user" }]);
	});
	it.each(["scope", "expiry", "revoke", "application", "owner"])(
		"rejects current %s invalidation without creating rows",
		async (kind) => {
			if (kind === "scope")
				await sql`update platform.platform_api_credentials set scopes='["agent:read"]'::jsonb where id='application'`;
			if (kind === "expiry")
				await sql`update platform.platform_api_credentials set expires_at=clock_timestamp()-interval '1 second' where id='application'`;
			if (kind === "revoke")
				await sql`update platform.platform_api_credentials set revoked_at=clock_timestamp() where id='application'`;
			if (kind === "application")
				await sql`update platform.platform_applications set status='disabled'`;
			if (kind === "owner")
				await sql`insert into platform.platform_user_disables(user_id) values('human-owner')`;
			expect((await request()).status).toBeGreaterThanOrEqual(400);
			expect(await effects()).toEqual({
				agents: 0,
				grants: 0,
				keys: 0,
				outbox: 0,
				idempotency: 0,
			});
		},
	);
	it("blocks replay after manage is revoked while use remains granted", async () => {
		expect((await request()).status).toBe(201);
		await sql`update platform.agent_principal_grants set revoked_at=clock_timestamp() where grant_type='manage'`;
		expect((await request()).status).toBe(404);
		expect(await effects()).toEqual({
			agents: 1,
			grants: 2,
			keys: 1,
			outbox: 1,
			idempotency: 1,
		});
	});
	it("requires the application's own deployment create permission", async () => {
		await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision) values('other-app','Other robot','same-id','app-1')`;
		await sql`update platform.platform_api_credentials set principal_id='other-app' where id='application'`;
		expect((await request()).status).toBe(403);
		expect(await effects()).toEqual({
			agents: 0,
			grants: 0,
			keys: 0,
			outbox: 0,
			idempotency: 0,
		});
	});
	it("creates custom Agents without a Relay Key or approval", async () => {
		imageAdmission.mockImplementationOnce(async (input) => ({
			schemaVersion: 1,
			status: "admitted",
			agentId: input.agentId,
			requestId: input.requestId,
			source: {
				kind: "custom",
				imageDigest: `sha256:${"a".repeat(64)}`,
				admissionRevision: "registry-1",
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
				connectionEnabled: false,
			},
		}));
		const response = await request("custom", material.application, {
			schemaVersion: 2,
			name: body.name,
			description: body.description,
			source: {
				kind: "custom",
				imageReference: `registry.example/agent@sha256:${"a".repeat(64)}`,
				interactionMode: "self-managed",
				identityResponsibility: "self-managed",
			},
			coOwnerIds: [],
			availability: [],
			environment: [],
			secrets: [],
		});
		expect(response.status).toBe(201);
		expect(await effects()).toEqual({
			agents: 1,
			grants: 2,
			keys: 0,
			outbox: 1,
			idempotency: 1,
		});
		expect(candidates).not.toHaveBeenCalled();
	});
	it.each([false, true])(
		"rolls all creation effects back when audit fails (deferred=%s)",
		async (deferred) => {
			await sql`create function platform.creation_fault() returns trigger language plpgsql as $$ begin if NEW.action='api.agent.create.accepted' then raise exception 'private failure'; end if; return NEW; end $$`;
			await sql.unsafe(
				deferred
					? "create constraint trigger creation_fault after insert on platform.audit_events deferrable initially deferred for each row execute function platform.creation_fault()"
					: "create trigger creation_fault before insert on platform.audit_events for each row execute function platform.creation_fault()",
			);
			const response = await request();
			expect(response.status).toBe(503);
			expect(await response.text()).not.toContain("private failure");
			expect(await effects()).toEqual({
				agents: 0,
				grants: 0,
				keys: 0,
				outbox: 0,
				idempotency: 0,
			});
		},
	);
});
