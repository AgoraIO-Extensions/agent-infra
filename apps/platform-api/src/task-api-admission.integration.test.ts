import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import {
	TaskAcceptedV1Schema,
	TaskCancellationV1Schema,
	TaskProjectionV1Schema,
} from "@agent-infra/contracts/pilot";
import {
	createConversationEventUseCaseV1,
	createConversationExecutionUseCaseV1,
	type TaskUserDirectoryV1,
} from "@agent-infra/platform-core";
import {
	ExternalServiceStore,
	migratePlatformDatabase,
	PostgresConversationDispatchStoreV1,
	PostgresConversationEventTransactionV1,
	PostgresConversationExecutionTransactionV1,
	PostgresConversationQueryV1,
	PostgresRelayKeyVersionStoreV1,
	PostgresScopedPlatformAuditQueryV1,
} from "@agent-infra/platform-store";
import { Hono } from "hono";
import postgres from "postgres";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { agentConfigurationConformanceRecordV1 } from "../../../packages/platform-core/src/agent-configuration.conformance.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { markSessionSandboxReadyFixture } from "../../../packages/platform-store/src/session-sandbox.fixture.ts";
import { createClient } from "../../web/src/pilot/generated/client/index.ts";
import {
	cancelAgentTask,
	getAgentTask,
	submitAgentTask,
} from "../../web/src/pilot/generated/index.ts";
import { createClient as createCredentialClient } from "../../web/src/pilot/generated-v2/client/index.ts";
import { issuePersonalApiCredentialV2 } from "../../web/src/pilot/generated-v2/sdk.gen.ts";
import { createTaskRoutesDependenciesV1 } from "./http/task-dependencies.js";
import { registerTaskRoutes } from "./http/task-routes.js";
import {
	createPlatformApiShutdown,
	startPlatformApiFromDeployment,
} from "./index.js";

const material = {
	user: `papi_${"U".repeat(43)}`,
	application: `papi_${"A".repeat(43)}`,
};
const configuration = {
	...agentConfigurationConformanceRecordV1,
	schemaVersion: 1 as const,
	actions: [],
	actionSetRevision: "actions_1",
};
type Kind = keyof typeof material;
interface Accepted {
	conversationId: string;
	executionId: string;
	messageId: string;
}
let database: PostgresTestDatabase;
let sql: ReturnType<typeof postgres>;
const directoryItems = [
	{
		ref: "approved-ref",
		displayName: "Approved candidate",
		version: "issuer-v1",
	},
	{ ref: "second-ref", displayName: "Second candidate", version: "issuer-v2" },
];
const confirmSavedPersonalRelayKey = vi.fn(async () => true);
const supplierDirectory = vi.fn(
	async (id: string, revision: number, actor: { actorId: string }) => ({
		revision,
		directory: {
			schemaVersion: 2 as const,
			instanceId: id,
			subjectId: actor.actorId,
			items: directoryItems,
		},
	}),
);
const agentSupplierDirectory = vi.fn(
	async (id: string, revision: number, subjectId: string) => ({
		revision,
		directory: {
			schemaVersion: 3 as const,
			instanceId: id,
			subjectId,
			purpose: "agent-default" as const,
			items: directoryItems,
		},
	}),
);
let transaction: PostgresConversationExecutionTransactionV1;
let query: PostgresConversationQueryV1;
let auditQuery: PostgresScopedPlatformAuditQueryV1;
let router: Hono;
const directory: TaskUserDirectoryV1 = {
	async resolveUser() {
		return {
			schemaVersion: 1,
			userId: "same-id",
			accountStatus: "active",
			organizationIds: [],
			authorizationRevision: "user-1",
		};
	},
};
function request(path: string, kind: Kind, body?: unknown, key = "submit") {
	return router.request(path, {
		method: body === undefined ? "GET" : "POST",
		headers: {
			Authorization: `Bearer ${material[kind]}`,
			"Content-Type": "application/json",
			"Idempotency-Key": key,
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
async function submit(kind: Kind, key = "submit") {
	const response = await request(
		`/api/v1/agents/${configuration.agentId}/tasks`,
		kind,
		{ schemaVersion: 1, text: "synthetic private task input" },
		key,
	);
	expect(response.status).toBe(202);
	return (await response.json()) as Accepted;
}
const path = (task: Accepted) =>
	`/api/v1/conversations/${task.conversationId}/tasks/${task.executionId}`;
const cancel = (task: Accepted, kind: Kind, key = "cancel") =>
	request(`${path(task)}/cancel`, kind, { schemaVersion: 1 }, key);
async function snapshot(task: Accepted) {
	const [row] = await sql`
		select row_to_json(e) as execution, row_to_json(c) as conversation,
			row_to_json(m) as message, row_to_json(o) as outbox,
			(select boundary from platform.task_authorization_records where execution_id=e.execution_id) as authority,
			(select count(*)::int from platform.audit_events where target_id=e.execution_id and action='task.status.changed') as "statusAudits",
			(select count(*)::int from platform.conversation_events where execution_id=e.execution_id) as events,
			(select count(*)::int from platform.conversation_stops where execution_id=e.execution_id) as stops,
			(select count(*)::int from platform.idempotency_records where command_type='stop' and scope_id=c.id) as cancellations,
			(select count(*)::int from platform.conversation_audit_events where execution_id=e.execution_id and action='conversation.stop.accepted') as audits
		from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id
		join platform.conversation_messages m on m.execution_id=e.execution_id
		join platform.outbox_items o on o.id=${`conversation:turn:${task.executionId}`}
		where e.execution_id=${task.executionId}
	`;
	return row;
}
beforeAll(async () => {
	database = await startPostgresTestDatabase("task-api-admission");
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	sql = postgres(database.databaseUrl, { max: 1 });
	transaction = new PostgresConversationExecutionTransactionV1({
		confirmSavedPersonalRelayKey,
		databaseUrl: database.databaseUrl,
		userDirectory: directory,
		relayDirectory: {
			relayAuthorizations: supplierDirectory,
			agentRelayAuthorizations: agentSupplierDirectory,
		},
	});
	query = new PostgresConversationQueryV1({
		databaseUrl: database.databaseUrl,
	});
	auditQuery = new PostgresScopedPlatformAuditQueryV1({
		databaseUrl: database.databaseUrl,
	});
	router = new Hono();
	registerTaskRoutes(
		router,
		createTaskRoutesDependenciesV1({
			transaction,
			query,
			policy: { maximumWaitingTasksPerAgent: 8, waitingTimeoutMs: 30_000 },
		}),
	);
}, 120_000);
beforeEach(async () => {
	confirmSavedPersonalRelayKey.mockReset().mockResolvedValue(true);
	const sourceReference =
		configuration.source.kind === "standard"
			? configuration.source.templateId
			: configuration.source.imageDigest;
	await sql`truncate platform.agents, platform.conversations, platform.platform_applications, platform.platform_api_credentials, platform.relay_key_subjects cascade`;
	await sql`truncate platform.outbox_items, platform.idempotency_records, platform.audit_events`;
	await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${configuration.agentId},${configuration.revision},'agent-1')`;
	await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) values(${configuration.agentId},${configuration.revision},${sourceReference},now(),${sql.json(configuration as unknown as postgres.JSONValue)})`;
	await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values('agent-application',${configuration.agentId},'owner','Agent','Synthetic fixture','available','seed','seed',now(),1,1,'ready','running',1,1)`;
	await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('agent-default',${configuration.agentId},1,1)`;
	await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('agent-default',${configuration.agentId},1,'original-key',${sql.json({ schemaVersion: 1, purpose: "agent-default", subjectId: configuration.agentId, keyId: "original-key", keyVersion: 1 })})`;
	await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('personal','same-id',1,1)`;
	await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('personal','same-id',1,'personal-original-key',${sql.json({ schemaVersion: 1, purpose: "personal", subjectId: "same-id", keyId: "personal-original-key", keyVersion: 1 })})`;
	await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision) values('same-id','Application','owner','app-1')`;
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${configuration.agentId},'user','same-id')`;
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${configuration.agentId},'application','same-id') on conflict do nothing`;
	for (const kind of ["user", "application"] as const) {
		await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values(${configuration.agentId},${kind},'same-id','use',${`use-${kind}`})`;
		await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes) values(${`credential-${kind}`},${kind},'same-id',${createHash("sha256").update(material[kind]).digest("hex")},${sql.json(["agent:read", "agent:use"])})`;
	}
});
afterAll(async () => {
	await transaction?.close();
	await query?.close();
	await auditQuery?.close();
	await sql?.end();
	await database?.stop();
});
it.each(["user", "application"] as const)(
	"returns the original authorization audit for a new %s Task admitted on api",
	async (kind) => {
		const task = await submit(kind, "scoped-authorization-audit");
		const authorizations = await sql<
			{ auditId: string; authorizationRecordId: string; channelId: string }[]
		>`
			select a.id as "auditId", r.id as "authorizationRecordId", e.channel_id as "channelId"
			from platform.conversation_executions e
			join platform.task_authorization_records r on r.execution_id = e.execution_id
			join platform.audit_events a on a.target_id = e.execution_id
				and a.action = 'task.authorization.accepted'
			where e.execution_id = ${task.executionId}
		`;
		expect(authorizations).toHaveLength(1);
		const [original] = authorizations;
		if (!original) throw new Error("Missing original Task authorization");
		expect(original.channelId).toBe("api");

		const identity = {
			kind: "api-credential" as const,
			material: material[kind],
			userDirectory: directory,
		};
		const metadata = { traceId: "scoped-audit", requestId: "scoped-audit" };
		const filters = {
			agentId: configuration.agentId,
			action: "task.authorization.accepted",
		};
		const expected = {
			auditId: original.auditId,
			authorizationRecordId: original.authorizationRecordId,
			action: "task.authorization.accepted",
			result: "accepted",
			agentId: configuration.agentId,
			executionId: task.executionId,
			conversationId: task.conversationId,
			actor: { kind, actorId: "same-id" },
			originalPrincipal: { kind, id: "same-id" },
		};
		await expect(
			auditQuery.listAudit(identity, { limit: 10, filters }, metadata),
		).resolves.toMatchObject({ items: [expected] });
		await expect(
			auditQuery.getAudit(
				identity,
				original.auditId,
				{ limit: 1, filters },
				metadata,
			),
		).resolves.toMatchObject(expected);

		// Both principal kinds have the same stable ID and a valid grant.
		const otherIdentity = {
			...identity,
			material: material[kind === "application" ? "user" : "application"],
		};
		await expect(
			auditQuery.listAudit(otherIdentity, { limit: 10, filters }, metadata),
		).resolves.toMatchObject({ items: [] });
		await expect(
			auditQuery.getAudit(
				otherIdentity,
				original.auditId,
				{ limit: 1, filters },
				metadata,
			),
		).rejects.toMatchObject({ code: "access_denied" });

		await sql`update platform.agent_principal_grants set revoked_at = now()
			where agent_id = ${configuration.agentId} and principal_type = ${kind}
				and principal_id = 'same-id' and grant_type = 'use'`;
		await expect(
			auditQuery.getAudit(
				identity,
				original.auditId,
				{ limit: 1, filters },
				metadata,
			),
		).rejects.toMatchObject({ code: "access_denied" });
	},
);

it("rejects a revoked saved Key on new personal API tasks and replays the original task", async () => {
	const original = await submit("user", "original-manual-task");
	confirmSavedPersonalRelayKey.mockReset().mockResolvedValue(false);
	expect(await submit("user", "original-manual-task")).toEqual(original);
	expect(confirmSavedPersonalRelayKey).not.toHaveBeenCalled();
	const rejected = await request(
		`/api/v1/agents/${configuration.agentId}/tasks`,
		"user",
		{ schemaVersion: 1, text: "new manual task" },
		"new-manual-task",
	);
	expect(rejected.status).toBe(409);
	expect(await rejected.json()).toMatchObject({ code: "ACTION_UNAVAILABLE" });
	expect(confirmSavedPersonalRelayKey).toHaveBeenCalledWith(
		{
			subjectId: "same-id",
			authorizationRevision: "user-1",
			keyId: "personal-original-key",
			keyVersion: 1,
		},
		expect.any(AbortSignal),
	);
	const versions =
		await sql`select relay_key_id, relay_key_version from platform.conversation_executions where relay_key_subject_id='same-id'`;
	expect(versions).toEqual([
		{ relay_key_id: "personal-original-key", relay_key_version: "1" },
	]);
});
it.each(["user", "application"] as const)(
	"#4444 first supplier candidate after clearing %s override",
	async (kind) => {
		const purpose = kind === "user" ? "personal" : "agent-default";
		const subject = kind === "user" ? "same-id" : configuration.agentId;
		const configured = configuration.modelConfiguration;
		if (!configured) throw Error("Expected endpoint in seeded standard agent");
		await sql`insert into platform.external_services(id,model_endpoint_id,revision,active,verified,enabled_once) values('test-provider',${configured.options[0]?.endpointId ?? ""},1,1,1,true)`;
		try {
			await sql`insert into platform.external_service_versions(id,revision,url,credential,relay_authorization) values('test-provider',1,'https://supplier.example','{}',true)`;
			if (kind === "application") {
				// This employee and the Agent deliberately share an ID and an endpoint.
				await sql`insert into platform.personal_relay_selections(subject_id,service_id,service_revision,revision,override_ref)
					values(${subject},'test-provider',1,1,'employee-only')`;
				agentSupplierDirectory.mockClear();
				const manual = await submit(kind, "saved-manual-key");
				const [row] =
					await sql`select relay_key_id from platform.conversation_executions where execution_id=${manual.executionId}`;
				expect(row?.relay_key_id).toBe("original-key");
				expect(agentSupplierDirectory).not.toHaveBeenCalled();
			}
			await sql`update platform.relay_key_subjects set current_version=null where purpose=${purpose} and subject_id=${subject}`;
			supplierDirectory.mockClear();
			agentSupplierDirectory.mockClear();
			const response = await request(
				`/api/v1/agents/${configuration.agentId}/tasks`,
				kind,
				{ schemaVersion: 1, text: "QA" },
				`initial-${kind}`,
			);
			expect(response.status).toBe(202);
			expect(supplierDirectory).toHaveBeenCalledTimes(kind === "user" ? 1 : 0);
			expect(agentSupplierDirectory).toHaveBeenCalledTimes(
				kind === "application" ? 1 : 0,
			);
			const { executionId } = (await response.json()) as Accepted;
			const [version] = await sql<
				{
					purpose: "personal" | "agent-default";
					subjectId: string;
					keyId: string;
					keyVersion: number;
					ref: string;
					version: string;
				}[]
			>`
				select v.purpose, v.subject_id as "subjectId", v.key_id as "keyId", v.key_version::int as "keyVersion",
					v.authorization_ref as ref, v.authorization_version as version
				from platform.conversation_executions e join platform.relay_key_versions v
					on (e.relay_key_purpose,e.relay_key_subject_id,e.relay_key_version)=(v.purpose,v.subject_id,v.key_version)
				where e.execution_id=${executionId}`;
			expect(version).toMatchObject({
				purpose,
				subjectId: subject,
				ref: "approved-ref",
				version: "issuer-v1",
			});
			if (!version) throw new Error("Missing accepted binding");
			const binding = {
				purpose: version.purpose,
				subjectId: subject,
				keyId: version.keyId,
				keyVersion: version.keyVersion,
			};
			if (kind === "application") {
				await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values(${subject},'owner',now())`;
				const choices = new ExternalServiceStore(database.databaseUrl);
				vi.spyOn(choices, "agentRelayAuthorizations").mockImplementation(
					agentSupplierDirectory,
				);
				try {
					const saved = await choices.agentRelaySelection(
						subject,
						"test-provider",
						{ actorId: "owner", traceId: "owner-choice" },
						AbortSignal.timeout(5000),
						{ expectedRevision: 0, ref: "second-ref" },
					);
					expect(saved.effectiveRef).toBe("second-ref");
					const changed = await submit(kind, "owner-changed");
					const [next] =
						await sql`select v.authorization_ref as ref,v.authorization_version as version
						from platform.conversation_executions e join platform.relay_key_versions v on v.key_id=e.relay_key_id where e.execution_id=${changed.executionId}`;
					expect(next).toEqual({ ref: "second-ref", version: "issuer-v2" });
				} finally {
					await choices.close();
				}
			}
			await sql`insert into platform.external_service_versions(id,revision,url,credential,relay_authorization) values('test-provider',2,'https://new.example','{}',true)`;
			await sql`update platform.external_services set revision=2,active=2,verified=2 where id='test-provider'`;
			const keys = new PostgresRelayKeyVersionStoreV1({
				databaseUrl: database.databaseUrl,
			});
			const issue = vi.fn(async () => ({
				schemaVersion: 1,
				...binding,
				crypto: {
					schemaVersion: 1,
					algorithmVersion: "aes-256-gcm:v1",
					wrappingAlgorithmVersion: "rsa-oaep-sha256:v1",
					wrappingKeyVersion: "test",
					aadVersion: "relay-key-aad:v1",
					dekFingerprint: "a".repeat(64),
					nonce: Buffer.alloc(12).toString("base64"),
					ciphertext: Buffer.alloc(16).toString("base64"),
					authenticationTag: Buffer.alloc(16).toString("base64"),
					wrappedDek: Buffer.alloc(384).toString("base64"),
				},
			}));
			try {
				expect(
					await keys.readForExecution(binding, "unknown-execution", issue),
				).toBeNull();
				expect(
					await keys.readForExecution(
						{ ...binding, subjectId: "foreign-subject" },
						executionId,
						issue,
					),
				).toBeNull();
				expect(issue).not.toHaveBeenCalled();
				expect(
					await keys.readForExecution(binding, executionId, issue),
				).toMatchObject(binding);
				expect(issue).toHaveBeenCalledExactlyOnceWith({
					executionId,
					serviceId: "test-provider",
					serviceRevision: 1,
					origin: "https://supplier.example",
					authorizationRef: "approved-ref",
					authorizationVersion: "issuer-v1",
					binding,
				});
			} finally {
				await keys.close();
			}
		} finally {
			await sql`truncate platform.external_services cascade`;
		}
	},
);
describe("actual Bearer Task admission and original-transaction waiting cancellation", () => {
	it("admits and replays a personal-device API task with no hosted Sandbox or model key", async () => {
		await sql`update platform.agent_principal_grants set revoked_at=now() where principal_type='application'`;
		await sql`delete from platform.agent_availability where agent_id=${configuration.agentId} and (target_type <> 'user' or target_id <> 'same-id')`;
		await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values(${configuration.agentId},'same-id',now())`;
		await sql`insert into platform.external_services(id,revision,active) values('personal-api-runtime',1,1)`;
		await sql`insert into platform.external_service_versions(id,revision,url,credential,runtime_discovery)
			values('personal-api-runtime',1,'https://example.invalid','{}',true)`;
		await sql`insert into platform.agent_personal_runtime_bindings(agent_id,revision,owner_id,service_id,target)
			values(${configuration.agentId},1,'same-id','personal-api-runtime','{"deviceRef":"test-mac","runtimeRef":"test-codex"}')`;
		const task = await submit("user", "personal-device-task");
		expect(await submit("user", "personal-device-task")).toEqual(task);
		expect(
			await sql`select e.personal_runtime_target->>'ownerId' as owner, e.personal_runtime_target=c.personal_runtime_target as pinned,
			e.sandbox_id,e.relay_key_id,e.model_option_id,o.payload->>'executionId'=e.execution_id as queued
			from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id
			join platform.outbox_items o on o.id='conversation:turn:'||e.execution_id where e.execution_id=${task.executionId}`,
		).toEqual([
			{
				owner: "same-id",
				pinned: true,
				sandbox_id: null,
				relay_key_id: null,
				model_option_id: null,
				queued: true,
			},
		]);
		expect(
			(await cancel(task, "user", "finish-personal-first-turn")).status,
		).toBe(202);
		expect(await submit("user", "personal-device-task")).toEqual(task);
		const continueTurn = (key: string) =>
			request(
				`/api/v1/agents/${configuration.agentId}/tasks`,
				"user",
				{
					schemaVersion: 1,
					conversationId: task.conversationId,
					text: "second fixture turn",
				},
				key,
			);
		const nextTurn = await continueTurn("personal-continuation");
		expect(nextTurn.status).toBe(202);
		const next = (await nextTurn.json()) as Accepted;
		expect(next.conversationId).toBe(task.conversationId);
		expect(next.executionId).not.toBe(task.executionId);
		const replay = await continueTurn("personal-continuation");
		expect(replay.status).toBe(202);
		expect(await replay.json()).toEqual(next);
		expect((await continueTurn("while-second-is-pending")).status).toBe(404);
		expect(
			await sql`select execution_id, personal_submit_fence from platform.conversation_executions
				where conversation_id=${task.conversationId} order by created_at, execution_id`,
		).toEqual([
			{ execution_id: task.executionId, personal_submit_fence: null },
			{ execution_id: next.executionId, personal_submit_fence: null },
		]);
		const separate = await submit("user", "separate-personal-task");
		expect(separate.conversationId).not.toBe(task.conversationId);
		expect(separate.executionId).not.toBe(task.executionId);
		expect((await request(path(task), "user")).status).toBe(200);
		expect((await request(path(task), "application")).status).toBe(404);
	});

	it.each([
		"current",
		"republished",
		"expired",
		"disabled",
		"grant-revoked",
	] as const)(
		"binds a personal Task to its directory snapshot and rechecks %s at dispatch",
		async (change) => {
			const now = Date.now();
			const binding = {
				schemaVersion: 1 as const,
				source: "employees",
				revision: "directory-1",
				fetchedAt: now - 1000,
				validUntil: now + 300_000,
			};
			await sql`insert into platform.agent_owners (agent_id,owner_id,created_at) values (${configuration.agentId},'owner',now())`;
			const employee = await directory.resolveUser("same-id");
			if (!employee) throw new Error("Expected the current test employee");
			const user = {
				...employee,
				directorySnapshotBinding: binding,
			};
			const resolve = vi
				.spyOn(directory, "resolveUser")
				.mockResolvedValue(user);
			const dispatch = new PostgresConversationDispatchStoreV1({
				databaseUrl: database.databaseUrl,
				userDirectory: directory,
			});
			try {
				const task = await submit("user");
				expect(
					(await snapshot(task))?.authority.directorySnapshotBinding,
				).toEqual(binding);
				if (change === "current")
					await markSessionSandboxReadyFixture(sql, task.conversationId);
				if (change === "expired") {
					vi.spyOn(Date, "now").mockReturnValue(binding.validUntil + 1);
					resolve.mockResolvedValue({
						...user,
						directorySnapshotBinding: {
							...binding,
							revision: "refreshed",
							fetchedAt: binding.validUntil,
							validUntil: binding.validUntil + 300_000,
						},
					});
				}
				if (change === "republished")
					resolve.mockResolvedValue({
						...user,
						directorySnapshotBinding: { ...binding, revision: "directory-2" },
					});
				if (change === "disabled")
					resolve.mockResolvedValue({ ...user, accountStatus: "disabled" });
				if (change === "grant-revoked")
					await sql`update platform.agent_principal_grants set revoked_at=clock_timestamp() where agent_id=${configuration.agentId} and principal_type='user' and principal_id='same-id' and grant_type='use'`;
				const decision = await dispatch.claim({
					schemaVersion: 1,
					itemId: `conversation:turn:${task.executionId}`,
					workerId: "directory-worker",
					leaseDurationMs: 30_000,
				});
				const after = await snapshot(task);
				if (change === "current") {
					expect(decision).toMatchObject({
						outcome: "claimed",
						claim: { executionId: task.executionId },
					});
					expect(after?.outbox).toMatchObject({
						status: "processing",
						lease_owner: "directory-worker",
					});
				} else {
					expect(decision.outcome).toBe("failed");
					expect(after?.execution.status).toBe("cancelled");
				}
			} finally {
				vi.restoreAllMocks();
				await dispatch.close();
			}
		},
	);
	it.each(["user", "application"] as const)(
		"cancels %s continuation after model fallback without an event sequence collision",
		async (kind) => {
			const initial = await submit(kind);
			expect((await cancel(initial, kind)).status).toBe(202);
			// Persist the former selection, which is absent from the current model configuration.
			await sql`update platform.conversations set selected_model_option_id = 'removed-option' where id = ${initial.conversationId}`;
			const response = await request(
				`/api/v1/agents/${configuration.agentId}/tasks`,
				kind,
				{
					schemaVersion: 1,
					conversationId: initial.conversationId,
					text: "controlled fallback continuation",
				},
				"continuation",
			);
			expect(response.status).toBe(202);
			const task = (await response.json()) as Accepted;
			const before = TaskProjectionV1Schema.parse(
				await (await request(path(task), kind)).json(),
			);
			expect(
				before.events.map((event) => [event.sequence, event.type]),
			).toEqual([
				[1, "task.status"],
				[2, "model.selection.fell_back"],
			]);
			// 原选项从未出现在本 Agent 的已应用修订中：记录 ID，显示名为 null（G-07）。
			expect(
				before.events.find(
					(event) => event.type === "model.selection.fell_back",
				),
			).toMatchObject({
				schemaVersion: 2,
				payload: {
					reason: "selection_unavailable",
					requestedModelOptionId: "removed-option",
					requestedModelDisplayName: null,
				},
			});
			expect((await cancel(task, kind, "cancel-continuation")).status).toBe(
				202,
			);
			const after = TaskProjectionV1Schema.parse(
				await (await request(path(task), kind)).json(),
			);
			expect(after.status).toBe("cancelled");
			expect(after.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
			expect((await cancel(task, kind, "cancel-continuation")).status).toBe(
				202,
			);
			expect(
				TaskProjectionV1Schema.parse(
					await (await request(path(task), kind)).json(),
				),
			).toEqual(after);
		},
	);
	it("freezes the trusted historical name on Task continuation without exposing the endpoint", async () => {
		const initial = await submit("user");
		expect((await cancel(initial, "user", "named-initial-cancel")).status).toBe(
			202,
		);
		const historical = {
			...configuration,
			revision: configuration.revision - 1,
			modelConfiguration: {
				...configuration.modelConfiguration,
				options: [
					{
						...configuration.modelConfiguration?.options[0],
						optionId: "removed-option",
						endpointId: "historical-endpoint",
						modelId: "shared-model",
					},
				],
			},
		};
		await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) values(${configuration.agentId},${historical.revision},'historical-model-fixture',now(),${sql.json(historical as unknown as postgres.JSONValue)})`;
		await sql`update platform.conversations set selected_model_option_id = 'removed-option' where id = ${initial.conversationId}`;
		let reads = 0;
		let alias = "Trusted Task model";
		const named = new PostgresConversationExecutionTransactionV1({
			confirmSavedPersonalRelayKey,
			databaseUrl: database.databaseUrl,
			userDirectory: directory,
			readRequestedModelDisplayName: async (model) => {
				reads += 1;
				expect(model).toEqual({
					endpointId: "historical-endpoint",
					modelId: "shared-model",
				});
				return alias;
			},
		});
		try {
			const app = new Hono();
			registerTaskRoutes(
				app,
				createTaskRoutesDependenciesV1({
					transaction: named,
					query,
					policy: { maximumWaitingTasksPerAgent: 8, waitingTimeoutMs: 30_000 },
				}),
			);
			const submitNamed = () =>
				app.request(`/api/v1/agents/${configuration.agentId}/tasks`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${material.user}`,
						"Content-Type": "application/json",
						"Idempotency-Key": "named-continuation",
					},
					body: JSON.stringify({
						schemaVersion: 1,
						conversationId: initial.conversationId,
						text: "controlled named continuation",
					}),
				});
			const response = await submitNamed();
			expect(response.status).toBe(202);
			const task = (await response.json()) as Accepted;
			const before = TaskProjectionV1Schema.parse(
				await (await request(path(task), "user")).json(),
			);
			expect(
				before.events.find(
					(event) => event.type === "model.selection.fell_back",
				),
			).toMatchObject({
				payload: {
					requestedModelOptionId: "removed-option",
					requestedModelDisplayName: alias,
				},
			});
			expect(JSON.stringify(before)).not.toContain("historical-endpoint");
			alias = "Later deployment name";
			expect((await submitNamed()).status).toBe(202);
			expect(
				TaskProjectionV1Schema.parse(
					await (await request(path(task), "user")).json(),
				),
			).toEqual(before);
			expect(reads).toBe(1);
		} finally {
			await named.close();
		}
	});

	it.each(["user", "application"] as const)(
		"uses identical hidden HTTP results for %s missing/revoked Bearer and foreign legacy channel probes",
		async (kind) => {
			const own = await submit(kind);
			const opposite = kind === "user" ? "application" : "user";
			const foreign = { ...own, conversationId: `legacy-${opposite}` };
			await sql`insert into platform.conversations(id, agent_id, actor_id, principal_type, channel_id, status, session_generation, authorization_revision)
				values (${foreign.conversationId}, ${configuration.agentId}, 'same-id', ${opposite}, ${`api:${opposite}`}, 'ready', 1, 'agent-1')`;
			const missing = { ...own, conversationId: "missing-conversation" };
			for (const mode of ["valid", "missing", "revoked"] as const) {
				if (mode === "revoked")
					await sql`update platform.platform_api_credentials set revoked_at = now() where id = ${`credential-${kind}`}`;
				const token =
					mode === "missing" ? `papi_${"Z".repeat(43)}` : material[kind];
				for (const task of mode === "valid"
					? [foreign, missing]
					: [own, foreign, missing]) {
					for (const operation of ["read", "cancel"] as const) {
						const response = await router.request(
							`${path(task)}${operation === "cancel" ? "/cancel" : ""}`,
							{
								method: operation === "read" ? "GET" : "POST",
								headers: {
									Authorization: `Bearer ${token}`,
									"Content-Type": "application/json",
									"Idempotency-Key": "probe",
								},
								...(operation === "cancel"
									? { body: JSON.stringify({ schemaVersion: 1 }) }
									: {}),
							},
						);
						expect(response.status).toBe(404);
						expect(await response.text()).not.toContain(
							"synthetic private task input",
						);
					}
				}
			}
		},
	);
	it.each(["user", "application"] as const)(
		"uses the original deployment loader and real HTTP to admit, bound, isolate and cancel %s waiting Tasks",
		async (kind) => {
			const moduleSpecifier = new URL(
				"../../../tests/fixtures/personal-credential-deployment.ts",
				import.meta.url,
			).href;
			const deployment: typeof import("../../../tests/fixtures/personal-credential-deployment.ts") =
				await import(moduleSpecifier);
			deployment.state.databaseUrl = database.databaseUrl;
			deployment.state.directoryMode = "active";
			deployment.state.directoryCalls = 0;
			const output = new PassThrough();
			output.resume();
			try {
				const running = await startPlatformApiFromDeployment({
					moduleSpecifier,
					port: 0,
					log: () => {},
					observabilityOptions: { output, otlpEndpoint: undefined },
				});
				try {
					const address = running.server.address();
					if (!address || typeof address === "string")
						throw new Error("Test API did not bind");
					const origin = `http://127.0.0.1:${address.port}`;
					const client = createClient({ baseUrl: origin });
					const send = (
						url: string,
						body?: unknown,
						key = "assembly-submit",
						token = material[kind],
					) =>
						fetch(`${origin}${url}`, {
							method: body === undefined ? "GET" : "POST",
							headers: {
								Authorization: `Bearer ${token}`,
								...(body === undefined
									? {}
									: {
											"Content-Type": "application/json",
											"Idempotency-Key": key,
										}),
							},
							...(body === undefined ? {} : { body: JSON.stringify(body) }),
							signal: AbortSignal.timeout(20_000),
						});
					const submitPath = `/api/v1/agents/${configuration.agentId}/tasks`;
					const input = {
						schemaVersion: 1 as const,
						text: "synthetic assembly input",
					};
					const accepted = await submitAgentTask({
						client,
						path: { agentId: configuration.agentId },
						body: input,
						headers: {
							Authorization: `Bearer ${material[kind]}`,
							"Idempotency-Key": "assembly-submit",
						},
						signal: AbortSignal.timeout(20_000),
					});
					expect(accepted.response?.status).toBe(202);
					const task = TaskAcceptedV1Schema.parse(accepted.data);
					const replay = await send(submitPath, input);
					expect(replay.status).toBe(202);
					expect(TaskAcceptedV1Schema.parse(await replay.json())).toEqual(task);
					const detail = await getAgentTask({
						client,
						path: {
							conversationId: task.conversationId,
							executionId: task.executionId,
						},
						headers: { Authorization: `Bearer ${material[kind]}` },
						signal: AbortSignal.timeout(20_000),
					});
					expect(detail.response?.status).toBe(200);
					expect(TaskProjectionV1Schema.parse(detail.data)).toMatchObject({
						executionId: task.executionId,
						status: "waiting",
						output: "",
					});
					const initial = await snapshot(task);
					expect(initial).toMatchObject({
						execution: {
							principal_type: kind,
							actor_id: "same-id",
							channel_id: "api",
							delivery_fence: 0,
							relay_key_id:
								kind === "user" ? "personal-original-key" : "original-key",
							relay_key_version: 1,
						},
						outbox: { status: "pending", lease_owner: null },
						stops: 0,
					});
					const opposite = kind === "user" ? "application" : "user";
					expect(
						(await send(path(task), undefined, "", material[opposite])).status,
					).toBe(404);
					expect(
						(
							await send(
								`${path(task)}/cancel`,
								{ schemaVersion: 1 },
								"opposite-cancel",
								material[opposite],
							)
						).status,
					).toBe(404);
					expect(
						(await send(submitPath, { ...input, text: "conflicting input" }))
							.status,
					).toBe(409);
					expect(
						(await send(submitPath, input, "assembly-second")).status,
					).toBe(202);
					expect((await send(submitPath, input, "assembly-full")).status).toBe(
						409,
					);
					expect(
						await sql`select execution_id from platform.conversation_executions`,
					).toHaveLength(2);
					expect(await sql`select id from platform.conversations`).toHaveLength(
						2,
					);
					await sql`update platform.platform_api_credentials set revoked_at=clock_timestamp() where id=${`credential-${kind}`}`;
					expect((await send(path(task))).status).toBe(404);
					expect(
						(
							await send(
								`${path(task)}/cancel`,
								{ schemaVersion: 1 },
								"revoked-cancel",
							)
						).status,
					).toBe(404);
					expect(await snapshot(task)).toEqual(initial);
					const replacement = `papi_${"R".repeat(43)}`;
					await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes) values('assembly-replacement',${kind},'same-id',${createHash("sha256").update(replacement).digest("hex")},${sql.json(["agent:read", "agent:use"])})`;
					expect(
						(await send(path(task), undefined, "", replacement)).status,
					).toBe(200);
					await sql`update platform.relay_key_subjects set current_version=null where (purpose='personal' and subject_id='same-id') or (purpose='agent-default' and subject_id=${configuration.agentId})`;
					const cancelled = await cancelAgentTask({
						client,
						path: {
							conversationId: task.conversationId,
							executionId: task.executionId,
						},
						body: { schemaVersion: 1 },
						headers: {
							Authorization: `Bearer ${replacement}`,
							"Idempotency-Key": "assembly-cancel",
						},
						signal: AbortSignal.timeout(20_000),
					});
					expect(cancelled.response?.status).toBe(202);
					expect(TaskCancellationV1Schema.parse(cancelled.data)).toEqual({
						schemaVersion: 1,
						executionId: task.executionId,
						status: "submitted",
					});
					const cancelledReplay = await send(
						`${path(task)}/cancel`,
						{ schemaVersion: 1 },
						"assembly-cancel",
						replacement,
					);
					expect(cancelledReplay.status).toBe(202);
					expect(await cancelledReplay.json()).toEqual({
						schemaVersion: 1,
						executionId: task.executionId,
						status: "submitted",
					});
					const final = await send(path(task), undefined, "", replacement);
					expect(final.status).toBe(200);
					expect(
						TaskProjectionV1Schema.parse(await final.json()),
					).toMatchObject({ status: "cancelled" });
					expect(await snapshot(task)).toMatchObject({
						execution: {
							status: "cancelled",
							delivery_fence: 0,
							relay_key_id:
								kind === "user" ? "personal-original-key" : "original-key",
							relay_key_version: 1,
						},
						message: { status: "failed", failure_code: "TASK_CANCELLED" },
						outbox: {
							status: "failed",
							lease_owner: null,
							lease_expires_at: null,
						},
						stops: 1,
						audits: 1,
						cancellations: 1,
						statusAudits: 1,
					});
					expect(
						await sql`select id from platform.outbox_items where operation='conversation.turn.stop.v1'`,
					).toHaveLength(0);
				} finally {
					await createPlatformApiShutdown(running)();
				}
			} finally {
				deployment.state.databaseUrl = "";
				output.destroy();
			}
		},
		30_000,
	);
	it.each(["user", "application"] as const)(
		"keeps %s terminal/replayed stop compatible with the original metadata recovery lock order",
		async (kind) => {
			const task = await submit(kind);
			await sql`insert into platform.agent_owners (agent_id,owner_id,created_at) values (${configuration.agentId},'owner',now())`;
			await markSessionSandboxReadyFixture(sql, task.conversationId);
			const dispatch = new PostgresConversationDispatchStoreV1({
				databaseUrl: database.databaseUrl,
				userDirectory: directory,
			});
			const eventTransaction = new PostgresConversationEventTransactionV1({
				databaseUrl: database.databaseUrl,
			});
			const terminalKey = "historical-runtime-terminal";
			try {
				const original = await dispatch.claim({
					schemaVersion: 1,
					itemId: `conversation:turn:${task.executionId}`,
					workerId: "historical-worker",
					leaseDurationMs: 30_000,
				});
				if (original.outcome !== "claimed")
					throw new Error("Missing original lease");
				const { claim } = original;
				const originalState = await dispatch.readRuntimeState({ claim });
				if (!originalState?.originalOperationDigest)
					throw new Error("Missing original Turn digest");
				// Substitute the send write-ahead for this controlled Host fixture.
				// The real Store binds Host acceptance to the original claim.
				await sql`
					update platform.conversation_executions
					set status='unknown',runtime_submit_protocol=${claim.executionSource ? "v4" : "v2"},
						original_operation_digest=${originalState.originalOperationDigest}
					where execution_id=${task.executionId}
				`;
				expect(
					await dispatch.recordRuntimeResponse({
						claim,
						hostSessionRef: "historical-session",
						originalOperationAccepted: true,
						transition: {
							executionStatus: "processing",
							conversationStatus: "active",
						},
					}),
				).toBe(true);
				expect((await cancel(task, kind)).status).toBe(202);
				const events = createConversationEventUseCaseV1({
					transaction: eventTransaction,
				});
				const delivery = {
					schemaVersion: 1 as const,
					conversationId: claim.conversationId,
					executionId: claim.executionId,
					sessionGeneration: claim.sessionGeneration,
					deliveryFence: claim.executionDeliveryFence,
					dispatchLease: {
						schemaVersion: 1 as const,
						itemId: claim.itemId,
						leaseOwner: claim.leaseOwner,
						deliveryFence: claim.deliveryFence,
					},
				};
				const tool = {
					kind: "tool",
					toolId: "synthetic.tool",
					operationRef: "historical-tool",
					attemptRef: "historical-attempt",
					connection: {
						serviceRef: "synthetic-connection",
						verification: "unverified",
						reason: "receipt_missing",
					},
				} as const;
				const startedAt = new Date().toISOString();
				for (const phase of ["intent", "started", "unknown"] as const) {
					const eventKey = `historical-tool-${phase}`;
					expect(
						await events.persist({
							...delivery,
							adapterEventKey: eventKey,
							runtimeCursor: eventKey,
							occurredAt: new Date().toISOString(),
							event: {
								schemaVersion: 2,
								type: "execution.operation",
								fact: {
									...tool,
									phase,
									...(phase === "intent" ? {} : { startedAt }),
								},
							},
						}),
					).toMatchObject({ outcome: "accepted" });
				}
				expect(
					await events.persist({
						...delivery,
						adapterEventKey: terminalKey,
						runtimeCursor: terminalKey,
						occurredAt: new Date().toISOString(),
						event: { type: "execution.status", status: "cancelled" },
						transition: {
							executionStatus: "cancelled",
							conversationStatus: "ready",
						},
					}),
				).toMatchObject({ outcome: "accepted" });
				expect(
					await dispatch.finish({ claim, status: "succeeded", transition: {} }),
				).toBe(true);
			} finally {
				await Promise.all([dispatch.close(), eventTransaction.close()]);
			}
			const authority = await transaction.authorizeTaskApi({
				material: material[kind],
				operation: "agent:use",
				conversationId: task.conversationId,
			});
			if (!authority) throw new Error("Missing actual caller authority");
			const commands = createTaskRoutesDependenciesV1({
				transaction,
				query,
				policy: { maximumWaitingTasksPerAgent: 8, waitingTimeoutMs: 30_000 },
			}).commands(authority);
			const recoveryConnection = postgres(database.databaseUrl, { max: 1 });
			const requestMetadataRecovery = (locked: postgres.TransactionSql) =>
				createConversationExecutionUseCaseV1({
					transaction: new PostgresConversationExecutionTransactionV1({
						confirmSavedPersonalRelayKey,
						transaction: locked,
						userDirectory: directory,
					}),
					authorization: {
						async authorize() {
							return { outcome: "allowed", authority };
						},
					},
				}).requestMetadataRecovery({
					schemaVersion: 1,
					conversationId: task.conversationId,
					executionId: task.executionId,
				});
			let stopping: ReturnType<typeof commands.stop> | undefined;
			try {
				await recoveryConnection.begin(async (locked) => {
					// Hide the terminal event within a savepoint to exercise missing
					// evidence without changing the committed Runtime history.
					const restore = new Error("Restore terminal fixture");
					await expect(
						locked.savepoint(async (fixture) => {
							const removed = await fixture`
							delete from platform.conversation_events
							where conversation_id=${task.conversationId} and execution_id=${task.executionId}
								and adapter_event_key=${terminalKey} and source='runtime'
							returning event_id
						`;
							expect(removed).toHaveLength(1);
							expect(await requestMetadataRecovery(fixture)).toEqual({
								outcome: "not_applicable",
							});
							throw restore;
						}),
					).rejects.toBe(restore);
				});
				for (const key of ["cancel", "terminal-again"]) {
					await recoveryConnection.begin(async (locked) => {
						await locked`select set_config('lock_timeout','1s',true)`;
						const [backend] = await locked<
							{ pid: number }[]
						>`select pg_backend_pid() as pid`;
						if (!backend) throw new Error("Missing recovery backend");
						await locked`select id from platform.conversations where id=${task.conversationId} for update`;
						stopping = commands.stop({
							schemaVersion: 1,
							command: "stop",
							conversationId: task.conversationId,
							targetExecutionId: task.executionId,
							idempotencyKey: key,
							traceId: "lock-regression",
							requestId: "lock-regression",
						});
						void stopping.catch(() => undefined);
						await expect
							.poll(
								async () => {
									const [state] = await sql<
										{ blocked: boolean }[]
									>`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and ${backend.pid}=any(pg_blocking_pids(pid)) and query like '%from platform.conversations%') as blocked`;
									return state?.blocked;
								},
								{ timeout: 2_000 },
							)
							.toBe(true);
						expect(await requestMetadataRecovery(locked)).toMatchObject({
							outcome:
								kind === "application"
									? "not_applicable"
									: key === "cancel"
										? "scheduled"
										: "coalesced",
						});
					});
					expect(await stopping).toMatchObject({
						result: {
							executionId: task.executionId,
							status: key === "cancel" ? "submitted" : "already_finished",
						},
					});
				}
			} finally {
				await Promise.allSettled([stopping]);
				await recoveryConnection.end();
			}
		},
		20_000,
	);
	it.each(["user", "application"] as const)(
		"fails closed when %s leaves waiting before cancellation obtains the original outbox",
		async (kind) => {
			const task = await submit(kind);
			const before = await snapshot(task);
			const observer = postgres(database.databaseUrl, { max: 1 });
			let cancelling: Promise<Response> | undefined;
			try {
				await sql.begin(async (locked) => {
					const [backend] = await locked<
						{ pid: number }[]
					>`select pg_backend_pid() as pid`;
					if (!backend) throw new Error("Missing original outbox backend");
					await locked`select id from platform.outbox_items where id=${`conversation:turn:${task.executionId}`} for update`;
					cancelling = Promise.resolve(cancel(task, kind));
					await expect
						.poll(
							async () => {
								const [state] = await observer<
									{ blocked: boolean }[]
								>`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and ${backend.pid}=any(pg_blocking_pids(pid)) and query like '%from platform.outbox_items%') as blocked`;
								return state?.blocked;
							},
							{ timeout: 2_000 },
						)
						.toBe(true);
					await locked`update platform.conversation_executions set status='submitted' where execution_id=${task.executionId}`;
				});
				expect((await cancelling)?.status).toBe(503);
				expect(await snapshot(task)).toEqual({
					...before,
					execution: { ...before?.execution, status: "submitted" },
				});
			} finally {
				await Promise.allSettled([cancelling]);
				await observer.end();
			}
		},
		20_000,
	);
	it.each(["user", "application"] as const)(
		"accepts, replays and cancels %s without replacing its fixed Key or dispatching a stop",
		async (kind) => {
			const task = await submit(kind);
			expect(await submit(kind)).toEqual(task);
			const [accepted] =
				await sql`select c.xmin::text as conversation,e.xmin::text as execution,m.xmin::text as message,o.xmin::text as outbox,a.xmin::text as authority,aa.xmin::text as authority_audit,i.xmin::text as idempotency,v.xmin::text as event,ca.xmin::text as audit from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id join platform.conversation_audit_events ca on ca.execution_id=e.execution_id and ca.action='conversation.task.accepted' join platform.conversation_messages m on m.execution_id=e.execution_id join platform.outbox_items o on o.id=${`conversation:turn:${task.executionId}`} join platform.task_authorization_records a on a.execution_id=e.execution_id join platform.audit_events aa on aa.target_id=e.execution_id and aa.action='task.authorization.accepted' join platform.idempotency_records i on i.result->>'executionId'=e.execution_id and i.command_type='task.submit' join platform.conversation_events v on v.execution_id=e.execution_id where e.execution_id=${task.executionId}`;
			if (!accepted) throw new Error("Missing accepted transaction facts");
			expect(new Set(Object.values(accepted)).size).toBe(1);
			const opposite = kind === "user" ? "application" : "user";
			expect((await request(path(task), opposite)).status).toBe(404);
			expect((await cancel(task, opposite)).status).toBe(404);
			await sql`update platform.relay_key_subjects set current_version=null where (purpose='personal' and subject_id='same-id') or (purpose='agent-default' and subject_id=${configuration.agentId})`;
			expect((await cancel(task, kind)).status).toBe(202);
			expect((await cancel(task, kind)).status).toBe(202);
			expect(
				await (await cancel(task, kind, "cancel-again")).json(),
			).toMatchObject({ status: "already_finished" });
			expect(await (await request(path(task), kind)).json()).toMatchObject({
				status: "cancelled",
			});
			const state = await snapshot(task);
			expect(state).toMatchObject({
				execution: {
					status: "cancelled",
					delivery_fence: 0,
					relay_key_id:
						kind === "user" ? "personal-original-key" : "original-key",
					relay_key_version: 1,
				},
				message: { status: "failed", failure_code: "TASK_CANCELLED" },
				outbox: { status: "failed", lease_owner: null, lease_expires_at: null },
				stops: 1,
				audits: 1,
			});
			const [settled] =
				await sql`select c.xmin::text as conversation,e.xmin::text as execution,m.xmin::text as message,o.xmin::text as outbox,s.xmin::text as stop,v.xmin::text as event,i.xmin::text as idempotency,ca.xmin::text as stop_audit,sa.xmin::text as status_audit,a.xmin::text as platform_audit from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id join platform.idempotency_records i on i.result->>'executionId'=e.execution_id and i.command_type='stop' and i.idempotency_key='cancel' join platform.conversation_audit_events ca on ca.execution_id=e.execution_id and ca.action='conversation.stop.accepted' join platform.conversation_audit_events sa on sa.execution_id=e.execution_id and sa.action='conversation.task.status' join platform.audit_events a on a.target_id=e.execution_id and a.action='task.status.changed' join platform.conversation_messages m on m.execution_id=e.execution_id join platform.outbox_items o on o.id=${`conversation:turn:${task.executionId}`} join platform.conversation_stops s on s.execution_id=e.execution_id join platform.conversation_events v on v.execution_id=e.execution_id and v.event_payload->>'status'='cancelled' where e.execution_id=${task.executionId}`;
			if (!settled) throw new Error("Missing cancellation transaction facts");
			expect(new Set(Object.values(settled)).size).toBe(1);
			expect(
				await sql`select id from platform.outbox_items where operation='conversation.turn.stop.v1'`,
			).toHaveLength(0);
		},
	);
	it.each(["user", "application"] as const)(
		"keeps %s's Conversation occupancy/session while cancelling waiting work with a different revision",
		async (kind) => {
			const task = await submit(kind);
			await sql`update platform.conversations set authorization_revision='old-conversation',status='active',host_session_ref='original-session' where id=${task.conversationId}`;
			expect((await cancel(task, kind)).status).toBe(202);
			expect((await snapshot(task))?.conversation).toMatchObject({
				status: "active",
				host_session_ref: "original-session",
				session_generation: 1,
				authorization_revision: "old-conversation",
			});
		},
	);
	it.each(["user", "application"] as const)(
		"rejects %s waiting cancellation with a mismatched original outbox or Message state without partial facts",
		async (kind) => {
			for (const fault of ["binding", "message"] as const) {
				const task = await submit(kind, `invalid-${fault}`);
				if (fault === "binding")
					await sql`update platform.outbox_items set payload=jsonb_set(payload,'{sessionGeneration}','99') where id=${`conversation:turn:${task.executionId}`}`;
				else
					await sql`update platform.conversation_messages set status='failed',failure_code='ORIGINAL_FAILURE' where execution_id=${task.executionId}`;
				const before = await snapshot(task);
				expect((await cancel(task, kind)).status).toBe(503);
				expect(await snapshot(task)).toEqual(before);
			}
		},
	);
	it.each(["user", "application"] as const)(
		"rejects %s waiting cancellation with missing or mismatched persisted typed authority",
		async (kind) => {
			for (const fault of ["missing", "typed-binding"] as const) {
				const task = await submit(kind, `authority-${fault}`);
				if (fault === "missing")
					await sql`delete from platform.task_authorization_records where execution_id=${task.executionId}`;
				else {
					const opposite = kind === "user" ? "application" : "user";
					await sql`update platform.task_authorization_records set boundary=jsonb_set(jsonb_set(boundary,'{principal,kind}',${sql.json(opposite)}),'{channelId}',${sql.json(`api:${opposite}`)}) where execution_id=${task.executionId}`;
				}
				const before = await snapshot(task);
				expect((await cancel(task, kind)).status).toBe(503);
				expect(await snapshot(task)).toEqual(before);
			}
		},
	);
	it.each(["user", "application"] as const)(
		"rolls back %s cancellation on either necessary audit failure or authority loss after the waiting finisher",
		async (kind) => {
			const task = await submit(kind);
			for (const fault of [
				"status-audit",
				"stop-audit",
				"credential",
				"disabled",
				"grant",
			] as const) {
				const before = await snapshot(task);
				const effect =
					fault === "credential"
						? `update platform.platform_api_credentials set expires_at=clock_timestamp()-interval '1 second' where id='credential-${kind}';`
						: fault === "disabled"
							? kind === "user"
								? "insert into platform.platform_user_disables(user_id,disabled_by) values('same-id','synthetic-admin');"
								: "update platform.platform_applications set status='disabled' where id='same-id';"
							: fault === "grant"
								? `update platform.agent_principal_grants set revoked_at=clock_timestamp() where principal_type='${kind}' and principal_id='same-id';`
								: "raise exception 'private audit fault';";
				const action =
					fault === "status-audit"
						? "task.status.changed"
						: "conversation.stop.accepted";
				await sql.unsafe(
					`create function platform.task_cancel_fault() returns trigger language plpgsql as $$ begin if NEW.action='${action}' then ${effect} end if; return NEW; end $$`,
				);
				const table =
					fault === "status-audit"
						? "platform.audit_events"
						: "platform.conversation_audit_events";
				await sql.unsafe(
					`create trigger task_cancel_fault before insert on ${table} for each row execute function platform.task_cancel_fault()`,
				);
				try {
					const response = await cancel(task, kind);
					expect(response.status).toBe(503);
					expect(await response.text()).not.toContain("private audit fault");
					expect(await snapshot(task)).toEqual(before);
					const [credential] =
						await sql`select expires_at from platform.platform_api_credentials where id=${`credential-${kind}`}`;
					expect(credential?.expires_at).toBeNull();
					expect(
						await sql`select user_id from platform.platform_user_disables where user_id='same-id'`,
					).toHaveLength(0);
					const [application] =
						await sql`select status from platform.platform_applications where id='same-id'`;
					expect(application?.status).toBe("active");
					const [grant] =
						await sql`select revoked_at from platform.agent_principal_grants where principal_type=${kind} and principal_id='same-id'`;
					expect(grant?.revoked_at).toBeNull();
				} finally {
					await sql.unsafe(`drop trigger task_cancel_fault on ${table}`);
					await sql.unsafe("drop function platform.task_cancel_fault()");
				}
			}
			expect((await cancel(task, kind)).status).toBe(202);
		},
	);
	it("uses formally issued user credentials for concurrent Task admission, audit rollback and durable HTTP cancellation", async () => {
		// Remove the older suite's seeded credentials: every token used below is
		// issued through the production HTTP endpoint with controlled identities.
		await sql`truncate platform.platform_api_credentials`;
		for (const userId of ["user_alice", "user_bob"]) {
			await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${configuration.agentId},'user',${userId})`;
			await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values(${configuration.agentId},'user',${userId},'use','formal-use-1')`;
			await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('personal',${userId},1,1)`;
			await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('personal',${userId},1,${`${userId}-key`},${sql.json({ schemaVersion: 1, purpose: "personal", subjectId: userId, keyId: `${userId}-key`, keyVersion: 1 })})`;
		}
		const moduleSpecifier = new URL(
			"../../../tests/fixtures/personal-credential-deployment.ts",
			import.meta.url,
		).href;
		const deployment: typeof import("../../../tests/fixtures/personal-credential-deployment.ts") =
			await import(moduleSpecifier);
		deployment.state.databaseUrl = database.databaseUrl;
		deployment.state.directoryMode = "active";
		deployment.state.directoryCalls = 0;
		const logLines: string[] = [];
		const output = new PassThrough();
		output.on("data", (chunk) => logLines.push(String(chunk)));
		let running = await startPlatformApiFromDeployment({
			moduleSpecifier,
			port: 0,
			log: (line) => logLines.push(line),
			observabilityOptions: { output, otlpEndpoint: undefined },
		});
		let shutdown = createPlatformApiShutdown(running);
		try {
			const address = running.server.address();
			if (!address || typeof address === "string")
				throw new Error("Test API did not bind");
			let origin = `http://127.0.0.1:${address.port}`;
			const issuer = createCredentialClient({ baseUrl: origin });
			const tokens: string[] = [];
			for (const auth of ["session_alice", "session_bob"]) {
				const issued = await issuePersonalApiCredentialV2({
					client: issuer,
					auth,
					body: { scopes: ["agent:read", "agent:use"], expiresAt: null },
					headers: { "Idempotency-Key": `formal-${auth}` },
				});
				expect(issued.response?.status).toBe(201);
				if (!issued.data?.credential)
					throw new Error("Formal issuer returned no credential");
				tokens.push(issued.data.credential);
			}
			const send = (
				url: string,
				body?: unknown,
				key = "formal-submit",
				token = tokens[0],
			) =>
				fetch(`${origin}${url}`, {
					method: body === undefined ? "GET" : "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
						"Idempotency-Key": key,
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					signal: AbortSignal.timeout(20_000),
				});
			// Admission snapshots exclude request-access audit rows and last-use
			// timestamps, which legitimately change before a rejected command.
			// Restart snapshots include all columns. Only counts/hashes are asserted.
			const facts = async (includeRequestFacts = false) => {
				const result: Record<string, { count: number; digest: string }> = {};
				for (const table of [
					"conversations",
					"conversation_executions",
					"conversation_messages",
					"outbox_items",
					"idempotency_records",
					"task_authorization_records",
					"task_control_records",
					"platform_api_credentials",
					"audit_events",
					"conversation_audit_events",
					"conversation_events",
					"conversation_stops",
					"relay_key_subjects",
					"relay_key_versions",
					"agent_configuration_revisions",
					"agent_principal_grants",
				]) {
					const [row] = await sql<
						{ count: number; rows: string }[]
					>`select count(*)::int as count, coalesce(jsonb_agg(value order by value::text), '[]'::jsonb)::text as rows from (select ${!includeRequestFacts && table === "platform_api_credentials" ? sql`to_jsonb(t) - 'last_used_at'` : sql`to_jsonb(t)`} as value from ${sql(`platform.${table}`)} t ${!includeRequestFacts && table === "audit_events" ? sql`where action <> 'task.api.access'` : sql``}) rows`;
					if (!row) throw new Error("Missing authoritative snapshot");
					result[table] = {
						count: row.count,
						digest: createHash("sha256").update(row.rows).digest("hex"),
					};
				}
				return result;
			};
			const submitPath = `/api/v1/agents/${configuration.agentId}/tasks`;
			const input = { schemaVersion: 1, text: "FORMAL_TASK_PRIVATE_BODY" };
			const concurrent = await Promise.all(
				Array.from({ length: 4 }, () => send(submitPath, input)),
			);
			expect(concurrent.map((response) => response.status)).toEqual([
				202, 202, 202, 202,
			]);
			const accepted = await Promise.all(
				concurrent.map(async (response) =>
					TaskAcceptedV1Schema.parse(await response.json()),
				),
			);
			const task = accepted[0];
			if (!task) throw new Error("Missing accepted Task");
			for (const replay of accepted) expect(replay).toEqual(task);
			const firstFacts = await facts();
			for (const table of [
				"conversations",
				"conversation_executions",
				"conversation_messages",
				"task_authorization_records",
			])
				expect(firstFacts[table]?.count).toBe(1);
			expect(firstFacts.outbox_items?.count).toBe(2);
			expect(
				await sql`select operation from platform.outbox_items order by operation`,
			).toEqual([
				{ operation: "conversation.sandbox.reconcile.v1" },
				{ operation: "conversation.turn.submit.v1" },
			]);
			expect((await snapshot(task))?.execution).toMatchObject({
				principal_type: "user",
				actor_id: "user_alice",
				channel_id: "api",
				status: "waiting",
				model_option_id: "model_primary",
				model_configuration_revision: configuration.revision,
				reasoning_level: "low",
				relay_key_purpose: "personal",
				relay_key_subject_id: "user_alice",
				relay_key_id: "user_alice-key",
				relay_key_version: 1,
			});
			const originalAudits = await sql<
				{ id: string; digest: string }[]
			>`select id, md5(to_jsonb(a)::text) as digest from platform.audit_events a order by id`;
			const conflicts = await Promise.all(
				Array.from({ length: 3 }, () =>
					send(submitPath, { ...input, text: "conflicting input" }),
				),
			);
			expect(conflicts.map((response) => response.status)).toEqual([
				409, 409, 409,
			]);
			// Failed HTTP attempts may add rejection audits, but cannot mutate any
			// accepted command's rows or leave correlated transaction orphans.
			const afterConflicts = await facts();
			const preservedAudits =
				await sql`select id, md5(to_jsonb(a)::text) as digest from platform.audit_events a where id = any(${originalAudits.map((row) => row.id)}) order by id`;
			expect(preservedAudits).toEqual(originalAudits);
			const additionalAudits =
				await sql`select distinct action from platform.audit_events where not (id = any(${originalAudits.map((row) => row.id)}))`;
			expect(additionalAudits).toEqual([{ action: "task.api.access" }]);
			for (const table of Object.keys(firstFacts))
				expect(afterConflicts[table]).toEqual(firstFacts[table]);
			const detail = await send(path(task));
			expect(detail.status).toBe(200);
			expect(TaskProjectionV1Schema.parse(await detail.json())).toMatchObject({
				executionId: task.executionId,
				status: "waiting",
			});
			for (const operation of ["query", "cancel", "continue"]) {
				const response =
					operation === "query"
						? await send(path(task), undefined, "", tokens[1])
						: operation === "cancel"
							? await send(
									`${path(task)}/cancel`,
									{ schemaVersion: 1 },
									"foreign-cancel",
									tokens[1],
								)
							: await send(
									submitPath,
									{ ...input, conversationId: task.conversationId },
									"foreign-continue",
									tokens[1],
								);
				expect(response.status).toBe(404);
				expect((await response.text()).includes(input.text)).toBe(false);
			}
			// Both pre-insert and commit-time required audit failures must roll
			// back admission, including the fresh Conversation and idempotency.
			for (const deferred of [false, true]) {
				await sql`create function platform.fail_task_admission_audit() returns trigger language plpgsql as $$ begin if NEW.action='task.authorization.accepted' then raise exception 'PRIVATE_ADMISSION_AUDIT'; end if; return NEW; end $$`;
				await sql.unsafe(
					deferred
						? "create constraint trigger fail_task_admission_audit after insert on platform.audit_events deferrable initially deferred for each row execute function platform.fail_task_admission_audit()"
						: "create trigger fail_task_admission_audit before insert on platform.audit_events for each row execute function platform.fail_task_admission_audit()",
				);
				try {
					const before = await facts();
					const response = await send(
						submitPath,
						input,
						`audit-failure-${deferred}`,
					);
					expect(response.status).toBe(503);
					expect(
						(await response.text()).includes("PRIVATE_ADMISSION_AUDIT"),
					).toBe(false);
					expect(await facts()).toEqual(before);
				} finally {
					await sql`drop trigger fail_task_admission_audit on platform.audit_events`;
					await sql`drop function platform.fail_task_admission_audit()`;
				}
			}
			const cancellation = await send(
				`${path(task)}/cancel`,
				{ schemaVersion: 1 },
				"formal-cancel",
			);
			expect(cancellation.status).toBe(202);
			expect(
				TaskCancellationV1Schema.parse(await cancellation.json()),
			).toMatchObject({ executionId: task.executionId, status: "submitted" });
			const terminal = await send(path(task));
			expect(terminal.status).toBe(200);
			expect(TaskProjectionV1Schema.parse(await terminal.json())).toMatchObject(
				{ status: "cancelled" },
			);
			const otherConfiguration = {
				...configuration,
				agentId: "formal-other-agent",
			};
			await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${otherConfiguration.agentId},${configuration.revision},'agent-1')`;
			await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) select ${otherConfiguration.agentId},revision,source_reference,created_at,${sql.json(otherConfiguration as unknown as postgres.JSONValue)} from platform.agent_configuration_revisions where agent_id=${configuration.agentId}`;
			await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values('formal-other-application',${otherConfiguration.agentId},'owner','Agent','Synthetic fixture','available','seed','seed',now(),1,1,'ready','running',1,1)`;
			await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values(${otherConfiguration.agentId},'user','user_alice','use','formal-use-1')`;
			await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${otherConfiguration.agentId},'user','user_alice')`;
			await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('agent-default',${otherConfiguration.agentId},1,1)`;
			await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('agent-default',${otherConfiguration.agentId},1,'other-key',${sql.json({ schemaVersion: 1, purpose: "agent-default", subjectId: otherConfiguration.agentId, keyId: "other-key", keyVersion: 1 })})`;
			const otherPath = `/api/v1/agents/${otherConfiguration.agentId}/tasks`;
			// Prove this is an accessible Agent, so the negative below exercises
			// Conversation binding rather than an unavailable target.
			const otherAccepted = await send(otherPath, input, "other-agent-task");
			expect(otherAccepted.status).toBe(202);
			await sql`insert into platform.conversations(id,agent_id,actor_id,principal_type,channel_id,status,session_generation,authorization_revision,last_conversation_cursor) values('formal-web-conversation',${configuration.agentId},'user_alice','user','web','ready',1,'agent-1',0)`;
			for (const [targetPath, conversationId] of [
				[otherPath, task.conversationId],
				[submitPath, "formal-web-conversation"],
			]) {
				if (!targetPath || !conversationId)
					throw new Error("Missing boundary fixture");
				const before = await facts();
				const response = await send(
					targetPath,
					{ ...input, conversationId },
					`boundary-${conversationId}`,
				);
				expect(response.status).toBe(404);
				expect(await facts()).toEqual(before);
			}
			const beforeRestart = await facts(true);
			const [serverBefore] =
				await sql`select system_identifier::text as identity, pg_postmaster_start_time()::text as started from pg_control_system()`;
			const [durability] =
				await sql`select current_setting('fsync') as fsync, current_setting('synchronous_commit') as synchronous_commit, current_setting('full_page_writes') as full_page_writes`;
			expect(durability).toEqual({
				fsync: "on",
				synchronous_commit: "on",
				full_page_writes: "on",
			});
			// Resolve the suite-owned container by its published port, never by
			// another lane's name or shared daemon-wide lifecycle operation.
			const execFile = promisify(execFileCallback);
			const { stdout } = await execFile("docker", [
				"ps",
				"--filter",
				"name=agent-infra-task-api-admission-",
				"--format",
				"{{.Names}}",
			]);
			let container: string | undefined;
			for (const name of stdout.trim().split("\n").filter(Boolean)) {
				const ports = await execFile("docker", ["port", name, "5432/tcp"]);
				if (
					ports.stdout.trim() ===
					`127.0.0.1:${new URL(database.databaseUrl).port}`
				)
					container = name;
			}
			if (!container)
				throw new Error("Cannot identify suite-owned PostgreSQL container");
			await shutdown();
			await transaction.close();
			await query.close();
			await sql.end();
			await execFile("docker", ["restart", "--time", "30", container]);
			const published = await execFile("docker", [
				"port",
				container,
				"5432/tcp",
			]);
			const port = published.stdout.trim().match(/:(\d+)$/)?.[1];
			if (!port)
				throw new Error("Restarted test PostgreSQL has no published port");
			const databaseUrl = new URL(database.databaseUrl);
			databaseUrl.port = port;
			database.databaseUrl = databaseUrl.href;
			sql = postgres(database.databaseUrl, { max: 1, connect_timeout: 1 });

			await expect
				.poll(
					async () => {
						try {
							await sql`select 1`;
							return true;
						} catch {
							return false;
						}
					},
					{ timeout: 20_000 },
				)
				.toBe(true);
			const [serverAfter] =
				await sql`select system_identifier::text as identity, pg_postmaster_start_time()::text as started from pg_control_system()`;
			expect(serverAfter?.identity).toBe(serverBefore?.identity);
			expect(serverAfter?.started).not.toBe(serverBefore?.started);
			expect(await facts(true)).toEqual(beforeRestart);
			deployment.state.databaseUrl = database.databaseUrl;
			running = await startPlatformApiFromDeployment({
				moduleSpecifier,
				port: 0,
				log: (line) => logLines.push(line),
				observabilityOptions: { output, otlpEndpoint: undefined },
			});
			shutdown = createPlatformApiShutdown(running);
			const restartedAddress = running.server.address();
			if (!restartedAddress || typeof restartedAddress === "string")
				throw new Error("Restarted API did not bind");
			origin = `http://127.0.0.1:${restartedAddress.port}`;

			const reopened = await send(path(task));
			expect(reopened.status).toBe(200);
			expect(TaskProjectionV1Schema.parse(await reopened.json())).toMatchObject(
				{ status: "cancelled" },
			);
			const replay = await send(
				`${path(task)}/cancel`,
				{ schemaVersion: 1 },
				"formal-cancel",
			);
			expect(replay.status).toBe(202);
			const auditRows =
				await sql`select to_jsonb(a) as audit from platform.audit_events a union all select to_jsonb(a) from platform.conversation_audit_events a`;
			const privateEvidence = JSON.stringify(auditRows) + logLines.join("");
			for (const secret of [
				...tokens,
				...tokens.map((token) =>
					createHash("sha256").update(token).digest("hex"),
				),
				input.text,
			])
				expect(privateEvidence.includes(secret)).toBe(false);
		} finally {
			await shutdown();
			output.destroy();
			// Restore the suite adapters too, so shuffled test order remains safe.
			await transaction.close();
			await query.close();
			transaction = new PostgresConversationExecutionTransactionV1({
				confirmSavedPersonalRelayKey,
				databaseUrl: database.databaseUrl,
				userDirectory: directory,
			});
			query = new PostgresConversationQueryV1({
				databaseUrl: database.databaseUrl,
			});
			router = new Hono();
			registerTaskRoutes(
				router,
				createTaskRoutesDependenciesV1({
					transaction,
					query,
					policy: { maximumWaitingTasksPerAgent: 8, waitingTimeoutMs: 30_000 },
				}),
			);
		}
	}, 60_000);
});

describe("#4273 human Task access intersection over HTTP and PostgreSQL", () => {
	it.each(["grant", "availability", "both"] as const)(
		"refuses submission, existing reads and cancellation after removing %s",
		async (removed) => {
			const original = await submit("user", "4273-positive");
			if (removed !== "availability")
				await sql`update platform.agent_principal_grants set revoked_at=clock_timestamp() where principal_type='user'`;
			if (removed !== "grant")
				await sql`delete from platform.agent_availability where agent_id=${configuration.agentId}`;
			const absent = { ...original, executionId: "absent-execution" };
			const hidden = await request(path(original), "user");
			const missing = await request(path(absent), "user");
			expect(hidden.status).toBe(404);
			expect(missing.status).toBe(404);
			const hiddenBody = (await hidden.json()) as { code: string };
			const missingBody = (await missing.json()) as { code: string };
			expect(hiddenBody.code).toBe("RESOURCE_UNAVAILABLE");
			expect(hiddenBody.code).toBe(missingBody.code);
			expect(
				(await cancel(original, "user", "4273-hidden-cancel")).status,
			).toBe(404);
			const next = await request(
				`/api/v1/agents/${configuration.agentId}/tasks`,
				"user",
				{ schemaVersion: 1, text: "controlled refusal" },
				"4273-new",
			);
			expect(next.status).toBe(403);
			expect(
				await sql`select execution_id from platform.conversation_executions`,
			).toHaveLength(1);
			// Application scope is independent of human scope, but its own entry is required.
			expect(
				(
					await request(
						`/api/v1/agents/${configuration.agentId}/tasks`,
						"application",
						{ schemaVersion: 1, text: "controlled app transition" },
						"4273-app",
					)
				).status,
			).toBe(removed === "grant" ? 202 : 403);
		},
	);
});

describe("#4273 mixed typed availability after #4304", () => {
	it.each(["user", "organization"] as const)(
		"keeps human %s access independent of application entries",
		async (mode) => {
			const originalResolver = directory.resolveUser;
			directory.resolveUser = async () => ({
				schemaVersion: 1,
				userId: "same-id",
				accountStatus: "active",
				organizationIds: mode === "organization" ? ["mixed-org"] : [],
				authorizationRevision: "user-1",
			});
			try {
				await sql`delete from platform.agent_availability where agent_id=${configuration.agentId}`;
				await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values
    (${configuration.agentId},'application','same-id'),
    (${configuration.agentId},'organization','mixed-org'),
    (${configuration.agentId},'user',${mode === "user" ? "same-id" : "another-user"})`;
				const original = await submit("user", "mixed-availability");
				expect((await request(path(original), "user")).status).toBe(200);
				expect((await cancel(original, "user", "mixed-cancel")).status).toBe(
					202,
				);
				expect(
					TaskProjectionV1Schema.parse(
						await (await request(path(original), "user")).json(),
					).status,
				).toBe("cancelled");
				await sql`delete from platform.agent_availability where agent_id=${configuration.agentId} and target_type::text<>'application'`;
				expect((await request(path(original), "user")).status).toBe(404);
				expect(
					(await cancel(original, "user", "mixed-denied-cancel")).status,
				).toBe(404);
				expect(
					(
						await request(
							`/api/v1/agents/${configuration.agentId}/tasks`,
							"user",
							{ schemaVersion: 1, text: "controlled refusal" },
							"mixed-denied-submit",
						)
					).status,
				).toBe(403);
				expect(
					await sql`select execution_id from platform.conversation_executions`,
				).toHaveLength(1);
				// An unrelated application entry cannot satisfy the original application scope.
				await sql`update platform.agent_availability set target_id='unrelated-application' where agent_id=${configuration.agentId}`;
				expect(
					(
						await request(
							`/api/v1/agents/${configuration.agentId}/tasks`,
							"application",
							{ schemaVersion: 1, text: "controlled transition" },
							"mixed-app-transition",
						)
					).status,
				).toBe(403);
			} finally {
				directory.resolveUser = originalResolver;
			}
		},
	);
});

describe("#4283 application Task scope intersection over HTTP/PostgreSQL", () => {
	it.each(["scope", "grant", "both"] as const)(
		"conceals original Tasks and refuses new use after removing %s",
		async (removed) => {
			await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${configuration.agentId},'application','same-id') on conflict do nothing`;
			const original = await submit("application", "4283-scoped");
			if (removed !== "grant")
				await sql`delete from platform.agent_availability where agent_id=${configuration.agentId} and target_type='application'`;
			if (removed !== "scope")
				await sql`update platform.agent_principal_grants set revoked_at=clock_timestamp() where principal_type='application'`;
			const hidden = await request(path(original), "application");
			const absent = await request(
				path({ ...original, executionId: "absent-execution" }),
				"application",
			);
			expect(hidden.status).toBe(404);
			expect(absent.status).toBe(404);
			expect(
				(await cancel(original, "application", "4283-hidden-cancel")).status,
			).toBe(404);
			expect(
				(
					await request(
						`/api/v1/agents/${configuration.agentId}/tasks`,
						"application",
						{ schemaVersion: 1, text: "controlled refusal" },
						"4283-denied",
					)
				).status,
			).toBe(403);
			expect(
				await sql`select execution_id from platform.conversation_executions`,
			).toHaveLength(1);
		},
	);
});

it("#4283 isolates two independently scoped applications with valid grants and credentials", async () => {
	const original = await submit("application", "4283-original");
	const otherMaterial = `papi_${"O".repeat(43)}`;
	await sql`insert into platform.platform_applications(id,name,responsible_user_id,authorization_revision) values('other-app','Another application','same-id','other-1')`;
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${configuration.agentId},'application','other-app')`;
	await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values(${configuration.agentId},'application','other-app','use','other-use-1')`;
	await sql`insert into platform.platform_api_credentials(id,principal_type,principal_id,credential_hash,scopes) values('other-app-credential','application','other-app',${createHash("sha256").update(otherMaterial).digest("hex")},'["agent:read","agent:use"]'::jsonb)`;
	const asOther = (url: string, body?: unknown, key = "other") =>
		router.request(url, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				Authorization: `Bearer ${otherMaterial}`,
				"Content-Type": "application/json",
				"Idempotency-Key": key,
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const accepted = await asOther(
		`/api/v1/agents/${configuration.agentId}/tasks`,
		{ schemaVersion: 1, text: "controlled second application" },
		"4283-other-positive",
	);
	expect(accepted.status).toBe(202);
	const own = TaskAcceptedV1Schema.parse(await accepted.json());
	expect(
		(
			await asOther(
				`/api/v1/conversations/${own.conversationId}/tasks/${own.executionId}`,
			)
		).status,
	).toBe(200);
	expect((await asOther(path(original))).status).toBe(404);
	expect(
		(
			await asOther(
				`${path(original)}/cancel`,
				{ schemaVersion: 1 },
				"4283-other-denied-cancel",
			)
		).status,
	).toBe(404);
	expect((await request(path(original), "application")).status).toBe(200);
	expect(await sql`select id from platform.task_control_records`).toHaveLength(
		0,
	);
});

it("#4283 refuses a foreign Conversation even when the application can use both Agents", async () => {
	const original = await submit("application", "4283-agent-a");
	const other = { ...configuration, agentId: "other-scoped-agent" };
	await sql`insert into platform.agents(id,current_configuration_revision,authorization_revision) values(${other.agentId},${other.revision},'agent-1')`;
	await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,trace_id,request_id,submitted_at,management_revision,approval_revision,service_availability,desired_state,workload_revision,fence) values('other-scoped-application',${other.agentId},'owner','Agent','Controlled fixture','available','seed','seed',now(),1,1,'ready','running',1,1)`;
	await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) select ${other.agentId},revision,source_reference,clock_timestamp(),${sql.json(other as unknown as postgres.JSONValue)} from platform.agent_configuration_revisions where agent_id=${configuration.agentId}`;
	await sql`insert into platform.agent_availability(agent_id,target_type,target_id) values(${other.agentId},'application','same-id')`;
	await sql`insert into platform.agent_principal_grants(agent_id,principal_type,principal_id,grant_type,authorization_revision) values(${other.agentId},'application','same-id','use','other-agent-use')`;
	await sql`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values('agent-default',${other.agentId},1,1)`;
	await sql`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values('agent-default',${other.agentId},1,'other-agent-key',${sql.json({ purpose: "agent-default", subjectId: other.agentId, keyId: "other-agent-key", keyVersion: 1 })})`;
	const target = `/api/v1/agents/${other.agentId}/tasks`;
	expect(
		(
			await request(
				target,
				"application",
				{ schemaVersion: 1, text: "controlled other Agent" },
				"4283-other-agent-positive",
			)
		).status,
	).toBe(202);
	expect(
		(
			await request(
				target,
				"application",
				{
					schemaVersion: 1,
					conversationId: original.conversationId,
					text: "controlled wrong binding",
				},
				"4283-other-agent-denied",
			)
		).status,
	).toBe(404);
	expect(
		await sql`select execution_id from platform.conversation_executions`,
	).toHaveLength(2);
});
