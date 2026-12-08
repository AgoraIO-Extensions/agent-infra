import { Buffer } from "node:buffer";
import { once } from "node:events";
import {
	ConversationArchiveRecoveryReceiptV1Schema,
	RecentPersonalConversationPageV2Schema,
} from "@agent-infra/contracts/pilot";
import type {
	AgentConfigurationRecordV2,
	WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import {
	migratePlatformDatabase,
	PostgresConversationQueryV1,
	PostgresTaskAuthorizationStoreV1,
} from "@agent-infra/platform-store";
import { serve } from "@hono/node-server";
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
import { agentConfigurationConformanceRecordV1 } from "../../../packages/platform-core/src/agent-configuration.conformance.js";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { seedSessionSandboxFixture } from "../../../packages/platform-store/src/session-sandbox.fixture.ts";
import { createPlatformApp } from "./app.js";
import { assemblePlatformApi, type PlatformApiAssembly } from "./assembly.js";
import { type IdentityAdapter, resolveIdentity } from "./http/identity.js";

const generated = await import(
	new URL("../../web/src/pilot/generated-v2/sdk.gen.ts", import.meta.url).href
);
const { createClient } = await import(
	new URL("../../web/src/pilot/generated-v2/client/index.ts", import.meta.url)
		.href
);
let database: PostgresTestDatabase | undefined;
let sql: ReturnType<typeof postgres>;
let query: PostgresConversationQueryV1;
let assembly: PlatformApiAssembly;
let server: ReturnType<typeof serve> | undefined;
let origin: string;
let disabled = false;
let directoryFails = false;
let browserFails = false;
let organizations = ["team"];
let changingPublication = false;
let publicationSequence = 0;

// Controlled cookie/directory subjects; this suite proves the production read path,
// not a real employee directory or browser-session deployment.
async function readDirectoryUser(userId: string) {
	if (directoryFails) throw new Error("private directory detail");
	return {
		schemaVersion: 1,
		userId,
		accountStatus: disabled ? "disabled" : "active",
		organizationIds: organizations,
		authorizationRevision: "current-directory",
		...(changingPublication
			? {
					directorySnapshotBinding: {
						schemaVersion: 1,
						source: "fixture-directory",
						revision: `publication-${++publicationSequence}`,
						fetchedAt: Date.now() - 1000,
						validUntil: Date.now() + 60_000,
					},
				}
			: {}),
	};
}

const identity: IdentityAdapter = {
	async resolve(request) {
		if (browserFails) throw new Error("private identity detail");
		const actor = request.headers
			.get("Cookie")
			?.match(/^fixture-session=(owner|other|admin)$/)?.[1];
		if (!actor) return null;
		return {
			schemaVersion: 1,
			userId: actor,
			displayName: actor,
			accountStatus: "active",
			organizationIds: ["team"],
			roles: actor === "admin" ? ["system_admin"] : ["employee"],
			authorizationRevision: "browser-snapshot",
		};
	},
	resolveUser: readDirectoryUser,
	resolveFreshUser: readDirectoryUser,

	async hydrateUsers() {
		return [];
	},
};

function configuration(
	agentId: string,
	custom = false,
	selfManaged = false,
): AgentConfigurationRecordV2 {
	return {
		...structuredClone(agentConfigurationConformanceRecordV1),
		agentId,
		revision: 2,
		...(custom
			? {
					source: {
						kind: "custom",
						imageDigest: `sha256:${"a".repeat(64)}`,
						admissionRevision: "fixture",
						interactionMode: selfManaged ? "self-managed" : "platform-adapter",
						...(selfManaged
							? { identityResponsibility: "self-managed" as const }
							: {}),
						connectionEnabled: false,
					},
					modelConfiguration: null,
					environment: [],
					secrets: [],
				}
			: {}),
	};
}

async function seedAgent(
	agentId: string,
	status:
		| "creating"
		| "available"
		| "stopped"
		| "creation_failed"
		| "disabled" = "available",
	service: "ready" | "starting" | "updating" | "unavailable" = "ready",
	custom = false,
	selfManaged = false,
) {
	const cfg = configuration(agentId, custom, selfManaged);
	const version = { configuration: cfg, deployment: {} };
	const verified = custom
		? {
				configuration: { ...configuration(agentId, true, false), revision: 1 },
				deployment: {},
			}
		: null;
	const workload: WorkloadReconciliationStateV1 = {
		schemaVersion: 1,
		agentId,
		sourceConfigurationRevision: 2,
		sourceLifecycleRevision: 1,
		revision: 2,
		fence: 1,
		phase: "preflight",
		candidate: version,
		verified,
		verifiedRevision: custom ? 1 : null,
		identity: null,
		rollback: false,
		failureCode: null,
		attempts: 0,
		...(custom ? { capabilities: { supplementaryInstruction: false } } : {}),
	};
	await sql`insert into platform.agents (id, current_configuration_revision, authorization_revision)
    values (${agentId}, 2, 'current-grants')`;
	await sql`insert into platform.agent_applications
    (id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at,
      management_revision, approval_revision, desired_state, workload_revision, fence, service_availability, failure_code)
    values (${`application-${agentId}`}, ${agentId}, 'owner', 'Fixture', 'Fixture', ${status}, 'trace', 'request', now(),
      1, 1, ${status === "stopped" || status === "disabled" ? "stopped" : "running"}, 2, 1,
      ${status === "available" ? service : null}, ${status === "creation_failed" ? "creation_not_ready" : service === "unavailable" ? "workload_unavailable" : null})`;
	await sql`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, configuration, created_at)
    values (${agentId}, 2, 'fixture', ${sql.json(cfg as unknown as postgres.JSONValue)}, now())`;
	await sql`insert into platform.agent_owners (agent_id, owner_id, created_at) values (${agentId}, 'owner', now())`;
	await sql`insert into platform.agent_availability (agent_id, target_type, target_id) values (${agentId}, 'organization', 'team')`;
	await sql`insert into platform.workload_reconciliations (agent_id, revision, state)
    values (${agentId}, 2, ${sql.json(workload as unknown as postgres.JSONValue)})`;
}

async function seedConversation(
	id: string,
	agentId: string,
	updatedAt: string,
	actor = "owner",
	channel = "web",
	principalType: "user" | "application" = "user",
) {
	await sql`insert into platform.conversations
    (id, agent_id, actor_id, principal_type, channel_id, status, session_generation, authorization_revision, created_at, updated_at)
    values (${id}, ${agentId}, ${actor}, ${principalType}, ${channel}, 'ready', 1, 'old-grants', '2026-09-01T00:00:00Z', ${updatedAt}::text::timestamptz)`;
}

function client(actor = "owner") {
	return createClient({
		baseUrl: origin,
		headers: { Cookie: `fixture-session=${actor}` },
	});
}
async function page(limit?: number, cursor?: string, actor = "owner") {
	const result = await generated.listRecentPersonalConversationsV2({
		client: client(actor),
		query: {
			includeReadOnly: true,
			...(limit === undefined ? {} : { limit }),
			...(cursor === undefined ? {} : { cursor }),
		},
	});
	expect(
		result.response.status,
		JSON.stringify({ limit: limit ?? 50, cursor, error: result.error }),
	).toBe(200);
	return RecentPersonalConversationPageV2Schema.parse(result.data);
}
async function error(
	url: string,
	status: number,
	code: string,
	headers: Record<string, string> = { Cookie: "fixture-session=owner" },
) {
	const response = await fetch(`${origin}${url}`, { headers });
	expect(response.status).toBe(status);
	const body = await response.json();
	expect(body).toMatchObject({ code });
	expect(JSON.stringify(body)).not.toContain("private");
}
const recentPath = "/api/v2/me/conversations/recent";

beforeAll(async () => {
	database = await startPostgresTestDatabase("1027-personal-recent");
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	sql = postgres(database.databaseUrl);
	query = new PostgresConversationQueryV1({
		databaseUrl: database.databaseUrl,
	});
	const unused = async () => {
		throw new Error("unused fixture adapter");
	};
	vi.stubEnv("PLATFORM_ORIGINAL_TURN_ARCHIVE_RECOVERY_WRITE", "true");
	try {
		assembly = assemblePlatformApi({
			taskAdmissionPolicy: {
				maximumWaitingTasksPerAgent: 2,
				waitingTimeoutMs: 60_000,
			},
			databaseUrl: database.databaseUrl,
			identity,
			admissions: {
				authorizationAdmission: { authorize: unused },
				imageAdmission: { admitImage: unused },
				modelAdmission: { admitModels: unused },
				secretAdmission: { admitSecrets: unused },
				channelAdmission: { admitChannels: unused },
			},
			allocateApplicationIds: unused,
			prepareApplicationSecrets: unused,
			prepareConfigurationSecrets: unused,
			presentAgent: unused,
		});
	} finally {
		vi.unstubAllEnvs();
	}

	server = serve({
		fetch: createPlatformApp(assembly.dependencies).fetch,
		hostname: "127.0.0.1",
		port: 0,
	});
	if (!server.listening) await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Fixture API did not bind");
	origin = `http://127.0.0.1:${address.port}`;
}, 120_000);

afterAll(async () => {
	await new Promise<void>((resolve, reject) =>
		server ? server.close((err) => (err ? reject(err) : resolve())) : resolve(),
	);
	await assembly?.close();
	await query?.close();
	await sql?.end();
	await database?.stop();
});

beforeEach(async () => {
	disabled = false;
	directoryFails = false;
	browserFails = false;
	organizations = ["team"];
	changingPublication = false;
	publicationSequence = 0;
	await sql`truncate platform.agents, platform.conversations cascade`;
	await seedAgent("a");
	await seedAgent("b");
	await seedAgent("c");
});

describe("recent generated client → production assembly/HTTP/Core → PostgreSQL", () => {
	it("keeps ordinary GET, SSE and legacy metadata recovery available across directory publications", async () => {
		await seedConversation("ordinary-read", "a", "2026-09-05T00:00:00Z");
		await seedSessionSandboxFixture(sql, "ordinary-read");
		changingPublication = true;
		const authorization = vi.spyOn(identity, "resolveFreshUser");
		try {
			const headers = { Cookie: "fixture-session=owner" };
			const detail = await fetch(
				`${origin}/api/v2/conversations/ordinary-read`,
				{ headers },
			);
			expect(detail.status).toBe(200);
			const events = await fetch(
				`${origin}/api/v2/conversations/ordinary-read/events`,
				{
					headers: { ...headers, "Last-Event-ID": "unknown-event" },
					signal: AbortSignal.timeout(3000),
				},
			);
			expect(events.status).toBe(200);
			const stream = await events.text();
			expect(stream).toContain("timeline.reload");
			expect(stream).not.toContain("authorization.revoked");

			const actor = await resolveIdentity(
				identity,
				new Request(origin, { headers }),
				"fixture",
			);
			const commands = assembly.dependencies.conversation.commands(actor);
			await expect(
				commands.requestMetadataRecovery?.({
					schemaVersion: 1,
					conversationId: "ordinary-read",
				}),
			).resolves.toEqual({ outcome: "not_applicable" });
			expect(publicationSequence).toBeGreaterThanOrEqual(3);
			expect(authorization).not.toHaveBeenCalled();
		} finally {
			authorization.mockRestore();
		}
	});

	it("rejects new and same-key archive requests if the directory changes during the final platform query", async () => {
		const conversationId = "archive-wait";
		const executionId = "archive-execution";
		const itemId = "conversation:turn:archive-execution";
		const relayKeyId = "archive-http-key";
		await seedConversation(
			conversationId,
			"a",
			"2026-09-05T00:00:00Z",
			"other",
		);
		await seedSessionSandboxFixture(sql, conversationId);
		await sql`update platform.conversations set host_session_ref='fixture-original-host' where id=${conversationId}`;
		await sql`insert into platform.relay_key_subjects (purpose,subject_id,last_version,current_version)
			values ('personal','other',1,1)`;
		await sql`insert into platform.relay_key_versions (purpose,subject_id,key_version,key_id,ciphertext)
			values ('personal','other',1,${relayKeyId},${sql.json({ purpose: "personal", subjectId: "other", keyVersion: 1, keyId: relayKeyId })})`;
		await sql`insert into platform.conversation_executions (
			execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,delivery_fence,
			authorization_revision,created_at,updated_at,sandbox_id,execution_source,relay_key_purpose,relay_key_subject_id,relay_key_id,
			relay_key_version,runtime_submit_protocol,original_operation_digest,accepted_original_host_session_ref)
			select ${executionId},conversation_id,'a','other','web','archive-turn','completed',1,1,'old-grants',now(),now(),
				sandbox_id,'web','personal','other',${relayKeyId},1,'v4',${"a".repeat(43)},'fixture-original-host'
			from platform.session_sandbox_allocations where conversation_id=${conversationId}`;
		await sql`insert into platform.outbox_items (id,scope_type,scope_id,operation,payload,status,trace_id,request_id)
			values (${itemId},'conversation',${conversationId},'conversation.turn.submit.v1',
				${sql.json({ schemaVersion: 1, conversationId, executionId, messageId: "archive-message", turnId: "archive-turn", sessionGeneration: 1 })},
				'failed','trace-fixture','request-fixture')`;
		await sql`insert into platform.audit_events (id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,agent_id,details)
			values (${`conversation.archive:${executionId}:0000000000000001`},'trace-fixture','system','worker-fixture','conversation.archive.observed',
				'execution',${executionId},'failed','request-fixture','a',
				${sql.json({ archive: { schemaVersion: 1, ref: "original-failure", revision: 1, status: "unavailable", startedAtMs: 1000, deadlineAtMs: 2000, lastProgressAtMs: null, cursor: null, acknowledgedCursor: null } })})`;
		const post = (key: string) =>
			fetch(
				`${origin}/api/v2/conversations/${conversationId}/executions/${executionId}/archive-recovery`,
				{
					method: "POST",
					headers: {
						Cookie: "fixture-session=other",
						"Content-Type": "application/json",
						"Idempotency-Key": key,
					},
					body: JSON.stringify({
						schemaVersion: 1,
						kind: "original-turn-archive",
						failureRef: "original-failure",
						failureRevision: 1,
					}),
				},
			);
		const initial = await post("archive-existing-01");
		expect(initial.status, await initial.clone().text()).toBe(202);
		const { outcome, recoveryRef } =
			ConversationArchiveRecoveryReceiptV1Schema.parse(await initial.json());
		expect(outcome).toBe("scheduled");
		// A settled intent remains replayable and leaves room to exercise a new write.
		await sql`update platform.outbox_items set status='succeeded' where id=${recoveryRef}`;
		const saved = () => sql`
			select id, 'intent' as kind from platform.outbox_items where scope_id=${itemId} and operation='conversation.archive.recovery.v1'
			union all select id, 'audit' as kind from platform.audit_events where target_id=${executionId} and action='conversation.archive.recovery.v1'
			order by kind,id`;
		const before = await saved();
		expect(before).toHaveLength(2);
		const capture =
			PostgresTaskAuthorizationStoreV1.prototype.captureUserBoundary;
		for (const [key, finalCheck] of [
			["archive-new-01", 3],
			["archive-existing-01", 2],
		] as const) {
			for (const failure of ["revoked", "unavailable"] as const) {
				const release = Promise.withResolvers<void>();
				const locked = Promise.withResolvers<void>();
				let blocker: Promise<unknown> | undefined;
				let blockerPid: number | undefined;
				let checks = 0;
				const spy = vi
					.spyOn(
						PostgresTaskAuthorizationStoreV1.prototype,
						"captureUserBoundary",
					)
					.mockImplementation(async function (
						this: PostgresTaskAuthorizationStoreV1,
						input,
					) {
						if (++checks === finalCheck) {
							blocker = sql.begin(async (tx) => {
								const [row] = await tx<
									{ pid: number }[]
								>`select pg_backend_pid() as pid`;
								await tx`lock table platform.agent_availability in access exclusive mode`;
								blockerPid = row?.pid;
								locked.resolve();
								await release.promise;
							});
							void blocker.catch(locked.reject);
							await locked.promise;
						}
						return capture.call(this, input);
					});
				const pending = post(key);
				try {
					await expect
						.poll(
							async () =>
								blockerPid === undefined
									? 0
									: (
											await sql`select 1 from pg_stat_activity where ${blockerPid} = any(pg_blocking_pids(pid))
							and query like '%agent_availability%'`
										).length,
							{ timeout: 3000, interval: 10 },
						)
						.toBeGreaterThan(0);
					if (failure === "revoked") organizations = [];
					else directoryFails = true;
					release.resolve();
					const response = await pending;
					expect(response.status).toBe(failure === "revoked" ? 404 : 503);
					expect(await response.text()).not.toContain(recoveryRef);
					expect(await saved()).toEqual(before);
				} finally {
					release.resolve();
					await blocker;
					await pending;
					spy.mockRestore();
					organizations = ["team"];
					directoryFails = false;
				}
			}
		}
	}, 30_000);

	it("projects confirmed checkpoint states to both opted-in Web lists", async () => {
		for (const [id, actor] of [
			["checkpoint", "owner"],
			["another-user", "other"],
		] as const) {
			await seedConversation(id, "a", "2026-09-05T00:00:00Z", actor);
			await seedSessionSandboxFixture(sql, id);
			await sql`update platform.session_sandbox_allocations set
				workspace_storage='checkpoint', checkpoint_last_sequence=1,
				checkpoint_state='{"current":{"sequence":1,"chain":[{"sequence":1,"kind":"full"}]}}',
				status='stopped', desired_state='stopped', resource_observation='{"status":"stopped"}'
				where conversation_id=${id}`;
		}
		await sql`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, status, trace_id)
			values ('checkpoint-stop', 'conversation', 'checkpoint', 'conversation.sandbox.reconcile.v1',
				'{"lifecycle":{"reason":"idle_reclaim","authority":{"targetDesiredState":"running"},"stopReceipt":{}}}', 'succeeded', 'trace-fixture')`;
		const list = async (path: string, optIn = true) => {
			const response = await fetch(origin + path, {
				headers: {
					Cookie: "fixture-session=owner",
					...(optIn && { "x-platform-workspace-retention": "1" }),
				},
			});
			expect(response.status).toBe(200);
			return RecentPersonalConversationPageV2Schema.parse(await response.json())
				.items;
		};
		const lists = [recentPath, "/api/v1/agents/a/conversations"];
		for (const path of lists) {
			expect(await list(path)).toMatchObject([
				{ conversationId: "checkpoint", workspaceRetentionStatus: "archived" },
			]);
			expect((await list(path, false))[0]).not.toHaveProperty(
				"workspaceRetentionStatus",
			);
		}
		await sql`update platform.outbox_items set status='retry_scheduled',
			payload=payload || '{"sessionGeneration":1}'::jsonb where id='checkpoint-stop'`;
		await sql`update platform.session_sandbox_allocations set status='applying', desired_state='running', resource_fence=2,
			checkpoint_state=checkpoint_state || '{"restore":{"generation":1,"resourceFence":2,"itemId":"checkpoint-stop","expected":{"sequence":1}}}'::jsonb
			where conversation_id='checkpoint'`;
		for (const path of lists) {
			expect(await list(path)).toMatchObject([
				{ conversationId: "checkpoint", workspaceRetentionStatus: "restoring" },
			]);
		}
		await sql`update platform.session_sandbox_allocations set resource_fence=3 where conversation_id='checkpoint'`;
		for (const path of lists) {
			expect(await list(`${path}?includeReadOnly=true`)).toMatchObject([
				{ conversationId: "checkpoint" },
			]);
			expect(
				(await list(`${path}?includeReadOnly=true`))[0],
			).not.toHaveProperty("workspaceRetentionStatus");
		}
	});
	it("omits legacy read-only rows by default before applying either Web list limit", async () => {
		await seedConversation("z-ready", "a", "2026-09-05T00:00:00Z");
		await seedSessionSandboxFixture(sql, "z-ready");
		await seedConversation("a-legacy", "a", "2026-09-06T00:00:00Z");
		for (const path of [recentPath, "/api/v1/agents/a/conversations"]) {
			const list = async (suffix: string) => {
				const response = await fetch(origin + path + "?limit=1" + suffix, {
					headers: { Cookie: "fixture-session=owner" },
				});
				expect(response.status).toBe(200);
				return RecentPersonalConversationPageV2Schema.parse(
					await response.json(),
				);
			};
			expect((await list("")).items.map((item) => item.conversationId)).toEqual(
				["z-ready"],
			);
			expect(
				(await list("&includeReadOnly=true")).items.map(
					(item) => item.conversationId,
				),
			).toEqual(["a-legacy"]);
		}
	});
	it("returns global top-N and traverses 132 rows with stable timestamp/ID ties and no per-Agent cap", async () => {
		for (let index = 0; index < 132; index++) {
			await seedConversation(
				`c-${String(index).padStart(3, "0")}`,
				["a", "a", "a", "b", "c"][index % 5] ?? "a",
				`2026-09-06T00:${String(Math.floor((131 - index) / 3)).padStart(2, "0")}:00.000900Z`,
			);
		}
		const expected =
			await sql`select id from platform.conversations order by updated_at desc, id desc`;
		for (const limit of [undefined, 1, 100]) {
			// The first read exercises this fresh Store pool's cold array binding.
			const { records: rows, unavailableAgents } =
				await query.readRecentPersonalConversations({
					user: {
						schemaVersion: 1,
						userId: "owner",
						accountStatus: "active",
						organizationIds: ["team"],
						authorizationRevision: "current-directory",
					},
					limit: (limit ?? 50) + 1,
					includeReadOnly: true,
				});
			expect(rows.map((row) => row.projection.conversationId)).toEqual(
				expected.slice(0, (limit ?? 50) + 1).map((row) => row.id),
			);
			expect(unavailableAgents).toEqual([]);
			const result = await page(limit);
			expect(result.items.map((item) => item.conversationId)).toEqual(
				expected.slice(0, limit ?? 50).map((row) => row.id),
			);
			expect(result).not.toHaveProperty("unavailableAgentIds");
			const core = await assembly.dependencies.conversation.recent?.list(
				"owner",
				{ limit, includeReadOnly: true },
			);
			expect(core?.items.map((item) => item.conversationId)).toEqual(
				expected.slice(0, limit ?? 50).map((row) => row.id),
			);
		}
		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const result = await page(50, cursor);
			seen.push(...result.items.map((item) => item.conversationId));
			cursor = result.nextCursor ?? undefined;
		} while (cursor);
		expect(seen).toEqual(expected.map((row) => row.id));
		expect(new Set(seen).size).toBe(132);
	});

	it("lists a conversation of an API-created Agent without failing the page (#2775)", async () => {
		// API 创建的 Agent 没有审批修订号，管理状态须带 creationChannel 才能被 Core 接受。
		await sql`update platform.agent_applications
			set creation_channel = 'api', creator_principal_type = 'user',
				creator_principal_id = 'owner', approval_revision = null
			where agent_id = 'a'`;
		await seedConversation("api-created", "a", "2026-10-02T00:00:00Z");
		await seedConversation("web-created", "b", "2026-10-01T00:00:00Z");
		const result = await page(10);
		expect(result.items.map((item) => item.conversationId)).toEqual([
			"api-created",
			"web-created",
		]);
	});

	it("keeps application acceptance sessions out of the Owner and same-ID user's default lists", async () => {
		await sql`update platform.agent_applications
			set creation_channel = 'api', creator_principal_type = 'application',
				creator_principal_id = 'other', approval_revision = null
			where agent_id = 'a'`;
		await seedConversation("owner-web", "a", "2026-10-01T00:00:00Z");
		await seedConversation("other-web", "a", "2026-10-01T00:00:00Z", "other");
		await seedConversation(
			"acceptance-task",
			"a",
			"2026-10-02T00:00:00Z",
			"other",
			"api:application",
			"application",
		);
		await seedConversation(
			"legacy-acceptance-task",
			"a",
			"2026-10-03T00:00:00Z",
			"other",
			"api",
			"application",
		);
		for (const actor of ["owner", "other"]) {
			await seedSessionSandboxFixture(sql, `${actor}-web`);
			for (const path of [recentPath, "/api/v1/agents/a/conversations"]) {
				const response = await fetch(`${origin}${path}?limit=1`, {
					headers: { Cookie: `fixture-session=${actor}` },
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					items: [{ conversationId: `${actor}-web` }],
					nextCursor: null,
				});
			}
		}
	});

	it("uses PostgreSQL microseconds across a millisecond boundary instead of the public Date projection", async () => {
		await seedConversation("a-new", "a", "2026-09-06T00:00:00.000900Z");
		await seedConversation("z-old", "b", "2026-09-06T00:00:00.000100Z");
		const parameter = await sql
			.unsafe("select $1::text::timestamptz", ["2026-09-06T00:00:00.000900Z"])
			.describe();
		expect(parameter.types).toEqual([25]);
		const stored = await sql`select id,
			to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as timestamp
			from platform.conversations order by updated_at desc, id desc`;
		expect(stored.map((row) => [row.id, row.timestamp])).toEqual([
			["a-new", "2026-09-06T00:00:00.000900Z"],
			["z-old", "2026-09-06T00:00:00.000100Z"],
		]);
		const first = await page(1);
		const second = await page(1, first.nextCursor ?? undefined);
		expect(first.items[0]?.conversationId).toBe("a-new");
		expect(second.items[0]?.conversationId).toBe("z-old");
		expect(first.items[0]?.updatedAt).toBe(second.items[0]?.updatedAt);
		expect(
			Buffer.from(
				(first.nextCursor ?? "").slice("recent.v1.".length),
				"base64url",
			).toString(),
		).toContain(".000900Z");
		const { records: rows, unavailableAgents } =
			await query.readRecentPersonalConversations({
				user: {
					schemaVersion: 1,
					userId: "owner",
					accountStatus: "active",
					organizationIds: ["team"],
					authorizationRevision: "now",
				},
				limit: 3,
				includeReadOnly: true,
			});
		expect(rows.map((row) => row.position.updatedAt)).toEqual([
			"2026-09-06T00:00:00.000900Z",
			"2026-09-06T00:00:00.000100Z",
		]);
		expect(unavailableAgents).toEqual([]);
	});

	it("excludes >250 newer unauthorized/self-managed/foreign-channel rows before the global limit", async () => {
		await seedAgent("unauthorized");
		await seedAgent("self", "available", "updating", true, true);
		await seedAgent("unknown");
		await sql`delete from platform.agent_owners where agent_id in ('unauthorized','unknown')`;
		await sql`delete from platform.agent_availability where agent_id in ('unauthorized','unknown')`;
		await sql`delete from platform.workload_reconciliations where agent_id = 'unknown'`;
		for (let index = 0; index < 260; index++) {
			await seedConversation(
				`excluded-${index}`,
				["unauthorized", "self", "unknown"][index % 3] ?? "self",
				"2026-09-07T00:00:00.000000Z",
			);
		}
		await seedConversation(
			"unknown-other",
			"a",
			"2026-09-08T00:00:00.000000Z",
			"other",
		);
		await seedConversation(
			"wecom",
			"a",
			"2026-09-08T00:00:00.000000Z",
			"owner",
			"wecom",
		);
		await seedConversation(
			"api",
			"a",
			"2026-09-08T00:00:00.000000Z",
			"owner",
			"api",
		);
		for (let index = 0; index < 126; index++)
			await seedConversation(
				`eligible-${String(index).padStart(3, "0")}`,
				["a", "b", "c"][index % 3] ?? "a",
				"2026-09-06T00:00:00.000000Z",
			);
		const first = await page();
		expect(first.items).toHaveLength(50);
		// Ungranted and self-managed Agents are neither listed nor named.
		expect(first).not.toHaveProperty("unavailableAgentIds");
		expect(first.items.map((item) => item.conversationId)).toEqual(
			Array.from(
				{ length: 50 },
				(_, i) => `eligible-${String(125 - i).padStart(3, "0")}`,
			),
		);
	});

	it("isolates owner, shared user and administrator histories and rereads grants through old cursors", async () => {
		for (const actor of ["owner", "other", "admin"])
			for (const id of ["a", "z"])
				await seedConversation(
					`${actor}-${id}`,
					"a",
					"2026-09-06T00:00:00.000000Z",
					actor,
				);
		const first = await page(1);
		expect(
			(await page(100, undefined, "other")).items.map(
				(item) => item.conversationId,
			),
		).toEqual(["other-z", "other-a"]);
		expect(
			(await page(100, undefined, "admin")).items.map(
				(item) => item.conversationId,
			),
		).toEqual(["admin-z", "admin-a"]);
		await error(
			`${recentPath}?cursor=${first.nextCursor}`,
			400,
			"INVALID_REQUEST",
			{ Cookie: "fixture-session=other" },
		);
		await sql`delete from platform.agent_owners where agent_id='a'`;
		organizations = [];
		expect((await page(50, first.nextCursor ?? undefined)).items).toEqual([]);
		disabled = true;
		await error(
			`${recentPath}?cursor=${first.nextCursor}`,
			403,
			"AUTHORIZATION_REVOKED",
		);
	});

	it("retains stopped, disabled, creating, updating, starting and faulted histories with the existing send gates", async () => {
		const states = [
			["stopped", "stopped", "ready", false],
			["disabled", "disabled", "ready", false],
			["creating", "creating", "ready", false],
			["failed", "creation_failed", "ready", false],
			["updating", "available", "updating", true],
			["starting", "available", "starting", false],
			["faulted", "available", "unavailable", false],
		] as const;
		for (const [id, status, service, custom] of states) {
			await seedAgent(id, status, service, custom);
			await seedConversation(
				`history-${id}`,
				id,
				"2026-09-06T00:00:00.000000Z",
			);
			const authorization =
				await assembly.dependencies.conversation.authorization.authorize(
					{
						schemaVersion: 1,
						userId: "owner",
						displayName: "Owner",
						accountStatus: "active",
						organizationIds: ["team"],
						roles: ["employee"],
						authorizationRevision: "old",
					},
					{
						schemaVersion: 1,
						operation: "message",
						conversationId: `history-${id}`,
					},
				);
			expect(authorization.outcome).not.toBe("allowed");
		}
		expect((await page()).items.map((item) => item.agentId).sort()).toEqual(
			states.map(([id]) => id).sort(),
		);
	});

	it.each(["missing", "stale", "unverified"])(
		"omits only the authorized Agent with %s channel facts and names it without poisoning foreign subjects (#3379)",
		async (kind) => {
			await seedAgent("bad", "available", "ready", true);
			if (kind === "missing")
				await sql`delete from platform.workload_reconciliations where agent_id='bad'`;
			if (kind === "stale")
				await sql`update platform.workload_reconciliations set state=jsonb_set(state,'{sourceConfigurationRevision}','1') where agent_id='bad'`;
			if (kind === "unverified")
				await sql`update platform.workload_reconciliations set state=state || '{"verified":null,"verifiedRevision":null}'::jsonb where agent_id='bad'`;
			await seedConversation(
				"foreign-bad",
				"bad",
				"2026-09-06T00:00:00.000000Z",
				"other",
			);
			// Another subject's history on the unknown Agent is neither listed nor named.
			expect(await page()).toEqual({ items: [], nextCursor: null });
			await seedConversation("own-bad", "bad", "2026-09-06T00:00:00.000000Z");
			await seedConversation("own-good", "a", "2026-09-05T00:00:00.000000Z");
			const result = await page();
			expect(result.items.map((item) => item.conversationId)).toEqual([
				"own-good",
			]);
			expect(result.unavailableAgentIds).toEqual(["bad"]);
			expect(JSON.stringify(result)).not.toMatch(
				/own-bad|sourceConfiguration|imageDigest|platform-adapter/,
			);
			expect((await page(50, undefined, "other")).unavailableAgentIds).toEqual([
				"bad",
			]);
		},
	);

	it.each(["unreconciled", "stopped-candidate"])(
		"keeps the list available when a stopped Agent's configuration revision is ahead of its Workload (%s, #3379)",
		async (shape) => {
			// Fixed-environment shape: the stopped Agent's WeCom unbind advanced the
			// configuration revision to 3 while the stopped Workload kept candidate 2.
			// The reconciler itself advances only the source revision of a stopped
			// Workload and keeps its old candidate until the Agent starts again.
			await seedAgent("stopped", "stopped");
			await sql`update platform.agents set current_configuration_revision = 3 where id = 'stopped'`;
			await sql`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, configuration, created_at)
			select agent_id, 3, source_reference, jsonb_set(configuration, '{revision}', '3'), now()
			from platform.agent_configuration_revisions where agent_id = 'stopped' and revision = 2`;
			if (shape === "stopped-candidate")
				await sql`update platform.workload_reconciliations
				set state = jsonb_set(state, '{sourceConfigurationRevision}', '3') where agent_id = 'stopped'`;
			for (let index = 0; index < 16; index++)
				await seedConversation(
					`stopped-${String(index).padStart(2, "0")}`,
					"stopped",
					`2026-09-07T00:00:${String(index).padStart(2, "0")}.000000Z`,
				);
			for (let index = 0; index < 5; index++) {
				await seedConversation(
					`eligible-${index}`,
					["a", "b", "c"][index % 3] ?? "a",
					`2026-09-0${index % 2 === 0 ? 8 : 6}T00:00:0${index}.000000Z`,
				);
			}
			const ordered = (
				await sql`select id from platform.conversations where agent_id <> 'stopped'
				order by updated_at desc, id desc`
			).map((row) => row.id);
			// The Store omits only the unconfirmed Agent and names its current grant.
			const read = await query.readRecentPersonalConversations({
				user: {
					schemaVersion: 1,
					userId: "owner",
					accountStatus: "active",
					organizationIds: ["team"],
					authorizationRevision: "current-directory",
				},
				limit: 51,
				includeReadOnly: true,
			});
			expect(read.records.map((row) => row.projection.conversationId)).toEqual(
				ordered,
			);
			expect(
				read.unavailableAgents.map(({ agent }) => [
					agent.agentId,
					agent.status,
				]),
			).toEqual([["stopped", "stopped"]]);
			const first = await page();
			expect(first.items.map((item) => item.conversationId)).toEqual(ordered);
			expect(first.unavailableAgentIds).toEqual(["stopped"]);
			// Keyset pagination stays over confirmed rows only and remains complete.
			const seen: string[] = [];
			let cursor: string | undefined;
			do {
				const result = await page(2, cursor);
				seen.push(...result.items.map((item) => item.conversationId));
				expect(result.items.every((item) => item.agentId !== "stopped")).toBe(
					true,
				);
				cursor = result.nextCursor ?? undefined;
			} while (cursor);
			expect(seen).toEqual(ordered);
			// The shared-scope user without own history on it is not told about it.
			expect(await page(50, undefined, "other")).toEqual({
				items: [],
				nextCursor: null,
			});
			// Once a restart reconciles revision 3, its rows return and the hint clears.
			await sql`update platform.workload_reconciliations
			set state = jsonb_set(jsonb_set(state, '{sourceConfigurationRevision}', '3'),
				'{candidate,configuration,revision}', '3')
			where agent_id = 'stopped'`;
			const recovered = await page();
			expect(recovered).not.toHaveProperty("unavailableAgentIds");
			expect(
				recovered.items.filter((item) => item.agentId === "stopped"),
			).toHaveLength(16);
			await sql`update platform.workload_reconciliations
			set state = jsonb_set(state, '{candidate,configuration,revision}', '2')
			where agent_id = 'stopped'`;
			expect((await page()).unavailableAgentIds).toEqual(["stopped"]);
			// Withdrawing the grant removes the hint as well as the rows.
			await sql`delete from platform.agent_owners where agent_id = 'stopped'`;
			await sql`delete from platform.agent_availability where agent_id = 'stopped'`;
			expect(await page()).not.toHaveProperty("unavailableAgentIds");
		},
	);

	it("re-reads an Agent whose Workload fails strict decoding as unavailable without truncating pages (#3379)", async () => {
		// The SQL mirror accepts the row, the strict decoder rejects the extra key.
		await sql`update platform.workload_reconciliations
			set state = state || '{"unexpected":true}'::jsonb where agent_id = 'b'`;
		for (let index = 0; index < 9; index++)
			await seedConversation(
				`row-${index}`,
				["a", "b", "c"][index % 3] ?? "a",
				`2026-09-06T00:00:0${index}.000000Z`,
			);
		const ordered = (
			await sql`select id from platform.conversations where agent_id <> 'b'
				order by updated_at desc, id desc`
		).map((row) => row.id);
		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const result = await page(2, cursor);
			seen.push(...result.items.map((item) => item.conversationId));
			if (cursor === undefined)
				expect(result.unavailableAgentIds).toEqual(["b"]);
			cursor = result.nextCursor ?? undefined;
		} while (cursor);
		expect(seen).toEqual(ordered);
	});

	it("refreshes the first page after an update and returns dependency failures as errors", async () => {
		await seedConversation("new", "a", "2026-09-06T00:01:00.000000Z");
		await seedConversation("old", "b", "2026-09-06T00:00:00.000000Z");
		expect((await page(1)).items[0]?.conversationId).toBe("new");
		await sql`update platform.conversations set updated_at='2026-09-08T00:00:00.000000Z' where id='old'`;
		expect((await page(1)).items[0]?.conversationId).toBe("old");
		directoryFails = true;
		await error(recentPath, 503, "DEPENDENCY_UNAVAILABLE");
		directoryFails = false;
		browserFails = true;
		await error(recentPath, 503, "DEPENDENCY_UNAVAILABLE");
		browserFails = false;
		await sql`alter table platform.conversations rename to unavailable_conversations`;
		try {
			await error(recentPath, 503, "DEPENDENCY_UNAVAILABLE");
		} finally {
			await sql`alter table platform.unavailable_conversations rename to conversations`;
		}
	});

	it("keeps multi-Execution history and projects the title without the remaining body or internal facts", async () => {
		await seedConversation("history", "a", "2026-09-06T00:00:00.000000Z");
		const title = "First conversation title item!";
		for (const index of [1, 2]) {
			await sql`insert into platform.conversation_executions (execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,delivery_fence,authorization_revision,created_at,updated_at)
        values (${`execution-${index}`},'history','a','owner','web',${`turn-${index}`},'completed',1,1,'old',now(),now())`;
			await sql`insert into platform.conversation_messages (message_id,conversation_id,actor_id,role,text,execution_id,status,created_at,updated_at)
        values (${`message-${index}`},'history','owner','user',${index === 1 ? `${title} private-body-1` : "private-body-2"},${`execution-${index}`},'submitted',now(),now())`;
			await sql`insert into platform.conversation_events
				(event_id,conversation_id,execution_id,adapter_event_key,sequence,conversation_cursor,event_type,event_payload,event_digest,runtime_cursor,occurred_at,source)
				values (${`event-${index}`},'history',${`execution-${index}`},${`adapter-${index}`},1,${index},'text.delta',
				${sql.json({ type: "text.delta", text: `private-result-${index}` })},${String(index).repeat(64)},${`runtime-${index}`},now(),'runtime')`;
		}
		await sql`update platform.conversations set last_conversation_cursor=2 where id='history'`;
		const before = await query.get(
			{ actorId: "owner", channelId: "web" },
			"history",
		);
		const result = await page();
		expect(JSON.stringify(result)).not.toMatch(
			/private-body|execution-1|sourceConfiguration|imageDigest|ownerIds/,
		);
		expect(result.items[0]).toMatchObject({ conversationId: "history", title });
		expect(
			await query.get({ actorId: "owner", channelId: "web" }, "history"),
		).toEqual(before);
		expect(before?.executions.map((item) => item.executionId).sort()).toEqual([
			"execution-1",
			"execution-2",
		]);
		expect(before?.events.map((item) => item.executionId)).toEqual([
			"execution-1",
			"execution-2",
		]);
		for (const index of [1, 2]) {
			const detail = await query.getExecution(
				{ actorId: "owner", channelId: "web" },
				"history",
				`execution-${index}`,
			);
			expect(detail?.events.map((item) => item.executionId)).toEqual([
				`execution-${index}`,
			]);
		}
	});

	it.each([
		"actorId=other",
		"channelId=wecom",
		"agentIds=a",
		"scope=all",
		"order=id.asc",
		"limit=0",
		"limit=101",
		"limit=1&limit=2",
		"cursor=x&cursor=y",
		"cursor=v1.b2xk",
		"cursor=recent.v2.eA",
		"limit=1.5",
	])("rejects strict query override/malformed input %s", async (search) => {
		await error(`${recentPath}?${search}`, 400, "INVALID_REQUEST");
	});

	it.each([
		[0, "foreign-query"],
		[1, "other"],
		[2, "wecom"],
		[3, "id.asc"],
		[4, "2026-09-06T00:00:00.000Z"],
		[4, "0000-01-01T00:00:00.000000Z"],
		[4, "2026-02-30T00:00:00.000900Z"],
	])(
		"rejects modified cursor binding/timestamp at HTTP (%s, %s)",
		async (index, value) => {
			await seedConversation("first", "a", "2026-09-07T00:00:00.000000Z");
			await seedConversation("last", "a", "2026-09-06T00:00:00.000000Z");
			const result = await page(1);
			const data = JSON.parse(
				Buffer.from(
					(result.nextCursor ?? "").slice("recent.v1.".length),
					"base64url",
				).toString(),
			);
			data[index] = value;
			const cursor = `recent.v1.${Buffer.from(JSON.stringify(data)).toString("base64url")}`;
			await error(`${recentPath}?cursor=${cursor}`, 400, "INVALID_REQUEST");
		},
	);

	it("requires the browser cookie and ignores forged identity headers", async () => {
		await error(recentPath, 401, "AUTHENTICATION_REQUIRED", {
			Authorization: "Bearer forged",
			"x-user-id": "owner",
		});
	});
});
