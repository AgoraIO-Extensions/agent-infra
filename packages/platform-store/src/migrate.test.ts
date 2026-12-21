import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { createAgentManagementV1 } from "@agent-infra/platform-core";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { getTableConfig } from "drizzle-orm/pg-core";
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import { agentConfigurationConformanceRecordV1 } from "../../platform-core/src/agent-configuration.conformance.ts";
import {
	migratePlatformDatabase,
	platformDatabaseUrlFromEnvironment,
} from "./migrate.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";
import {
	platformInfrastructureTables,
	platformStatusValues,
} from "./schema.ts";

type PostgresClient = ReturnType<typeof postgres>;
const migrations = readMigrationFiles({
	migrationsFolder: resolve(
		import.meta.dirname,
		"../../../migrations/platform",
	),
});
const eventSourceMigrationIndex = 9;
const eventPersistenceTimeMigrationIndex = 10;
const builtStore: typeof import("./index.ts") = await import(
	new URL("../dist/index.mjs", import.meta.url).href
);

let databaseUrl = "";
let testDatabase: PostgresTestDatabase | undefined;

async function expectConstraintFailure(
	operation: PromiseLike<unknown>,
	constraint: string,
): Promise<void> {
	try {
		await operation;
		expect.fail(`Expected ${constraint} to reject the write`);
	} catch (error) {
		expect(error).toMatchObject({ constraint_name: constraint });
	}
}

async function readPlatformCatalog(client: PostgresClient) {
	const columns = await client`
		select table_name, column_name, ordinal_position, data_type, udt_schema,
			udt_name, is_nullable, column_default
		from information_schema.columns
		where table_schema = 'platform'
		order by table_name, ordinal_position
	`;
	const checks = await client`
		select t.relname as table_name, c.conname as constraint_name,
			pg_get_constraintdef(c.oid, true) as definition
		from pg_constraint c
		join pg_class t on t.oid = c.conrelid
		join pg_namespace n on n.oid = t.relnamespace
		where n.nspname = 'platform' and c.contype = 'c'
		order by t.relname, c.conname
	`;
	const indexes = await client`
		select tablename, indexname, indexdef
		from pg_indexes
		where schemaname = 'platform'
		order by tablename, indexname
	`;
	const enums = await client`
		select t.typname, e.enumlabel, e.enumsortorder
		from pg_type t
		join pg_enum e on e.enumtypid = t.oid
		join pg_namespace n on n.oid = t.typnamespace
		where n.nspname = 'platform'
		order by t.typname, e.enumsortorder
	`;
	return {
		columns: [...columns],
		checks: [...checks],
		indexes: [...indexes],
		enums: [...enums],
	};
}

async function applyLegacyPlatformMigrations(client: PostgresClient) {
	for (const migration of migrations.slice(0, eventSourceMigrationIndex)) {
		for (const statement of migration.sql) await client.unsafe(statement);
	}
}

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("platform-store-migrations");
	databaseUrl = testDatabase.databaseUrl;
}, 120_000);

afterAll(async () => testDatabase?.stop());

describe("Platform PostgreSQL migration foundation", () => {
	it("accepts only the dedicated Platform database setting", () => {
		expect(
			platformDatabaseUrlFromEnvironment({
				PLATFORM_DATABASE_URL: databaseUrl,
			}),
		).toBe(databaseUrl);
		expect(() =>
			platformDatabaseUrlFromEnvironment({
				CONNECTION_DATABASE_URL: databaseUrl,
			}),
		).toThrow("PLATFORM_DATABASE_URL is required");
		expect(() =>
			platformDatabaseUrlFromEnvironment({
				PLATFORM_DATABASE_URL: "https://db",
			}),
		).toThrow("PLATFORM_DATABASE_URL must be a PostgreSQL URL");
	});

	it("keeps the delivery status and fence of 0112 receipts when adding the final route", async () => {
		const database = await startPostgresTestDatabase(
			"wecom-final-route-upgrade",
		);
		const client = postgres(database.databaseUrl, { max: 1 });
		const folder = await mkdtemp(resolve(tmpdir(), "platform-through-0112-"));
		try {
			await cp(
				resolve(import.meta.dirname, "../../../migrations/platform"),
				folder,
				{ recursive: true },
			);
			const journalPath = resolve(folder, "meta/_journal.json");
			const journal = JSON.parse(await readFile(journalPath, "utf8"));
			// 0089 limits the rest of its transaction to two seconds. Apply the published checkpoints separately.
			for (const checkpoint of [89, 112]) {
				const entries = journal.entries.filter(
					(entry: { idx: number }) => entry.idx <= checkpoint,
				);
				await writeFile(journalPath, JSON.stringify({ ...journal, entries }));
				await builtStore.migratePlatformDatabase({
					...database,
					migrationsFolder: folder,
				});
			}
			const statuses = ["pending", "sending", "sent", "unknown"];
			for (const status of statuses) {
				await client`insert into platform.wecom_receipts(id,request_digest,scope,actor_id,task_boundary,channel_revision,authorization_revision,acceptance_status,reply_handle,expires_at,delivery_status,fence,pending_media_hint_key,created_at,updated_at)
                    values(${status},'fixture','{}','fixture','{}','channel-1','auth-1','accepted','original-handle',now(),${status},7,${status},now(),now())`;
			}
			await client`insert into platform.agents (id) values ('legacy-stream-agent')`;
			await client`insert into platform.wecom_connections (bot_id,agent_id,binding_reference,holder_id,fence,lease_until,status)
				values ('live','legacy-stream-agent','binding','original-holder',1,now()+interval '5 minutes','connected')`;
			await client`update platform.wecom_receipts set connection_bot_id='orphaned',connection_fence=1,
				stream_frame_seq=1,expires_at=created_at+interval '540 seconds' where id in ('pending','sending')`;
			await client`insert into platform.wecom_receipts(id,request_digest,scope,actor_id,task_boundary,channel_revision,authorization_revision,acceptance_status,reply_handle,expires_at,delivery_status,fence,created_at,updated_at,connection_bot_id,connection_fence,stream_frame_seq)
				values ('live','fixture','{}','fixture','{}','channel-1','auth-1','accepted','original-handle',now()+interval '540 seconds','pending',7,now(),now(),'live',1,1)`;
			await builtStore.migratePlatformDatabase(database);
			await builtStore.migratePlatformDatabase(database);
			expect(
				await client`select id,delivery_status,fence,pending_media_hint_key,reply_handle,stream_status,stream_revalidation_notice,final_route from platform.wecom_receipts where id<>'live' order by id`,
			).toEqual(
				statuses.map((status) => ({
					id: status,
					delivery_status: status,
					fence: 7,
					pending_media_hint_key: status,
					reply_handle: "original-handle",
					stream_status: "open",
					stream_revalidation_notice: null,
					final_route: null,
				})),
			);
			expect(
				await client`select id,expires_at=created_at+interval '330 seconds' as projected,
				coalesce(provider_reply_expires_at,expires_at)=created_at+interval '540 seconds' as original_provider
				from platform.wecom_receipts where id in ('live','pending','sending') order by id`,
			).toEqual([
				{ id: "live", projected: false, original_provider: true },
				{ id: "pending", projected: true, original_provider: true },
				{ id: "sending", projected: false, original_provider: true },
			]);
		} finally {
			await client.end();
			await database.stop();
			await rm(folder, { recursive: true, force: true });
		}
	}, 120_000);

	it("appends reclamation views to the published 0087 history without rewriting it", async () => {
		const database = await startPostgresTestDatabase("reclamation-upgrade");
		const client = postgres(database.databaseUrl, { max: 1 });
		const folder = await mkdtemp(resolve(tmpdir(), "platform-through-0087-"));
		try {
			const sourceFolder = resolve(
				import.meta.dirname,
				"../../../migrations/platform",
			);
			await cp(sourceFolder, folder, { recursive: true });
			const journalPath = resolve(folder, "meta/_journal.json");
			const journal = JSON.parse(await readFile(journalPath, "utf8"));
			journal.entries = journal.entries.filter(
				(entry: { idx: number }) => entry.idx <= 87,
			);
			await writeFile(journalPath, JSON.stringify(journal));
			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
				migrationsFolder: folder,
			});
			const before =
				await client`select hash, created_at from platform_migrations.history order by id`;
			const checkpoint = readMigrationFiles({ migrationsFolder: folder }).at(
				-1,
			);
			expect(before.at(-1)).toEqual({
				hash: checkpoint?.hash,
				created_at: String(checkpoint?.folderMillis),
			});
			expect(
				await client`select to_regnamespace('platform_reclamation_read') as projection`,
			).toEqual([{ projection: null }]);

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			const after =
				await client`select hash, created_at from platform_migrations.history order by id`;
			expect(after.slice(0, before.length)).toEqual(before);
			expect(after.slice(before.length)).toEqual(
				migrations.slice(before.length).map((migration) => ({
					hash: migration.hash,
					created_at: String(migration.folderMillis),
				})),
			);
			expect(
				await client`select viewname from pg_views where schemaname='platform_reclamation_read' order by viewname`,
			).toEqual([
				{ viewname: "allocations" },
				{ viewname: "outbox_items" },
				{ viewname: "stopped_audit" },
				{ viewname: "workspace_journal" },
				{ viewname: "workspace_state" },
			]);
		} finally {
			await client.end();
			await database.stop();
			await rm(folder, { recursive: true, force: true });
		}
	}, 120_000);

	it("appends executor reserve facts to the published 0091 history without rewriting it", async () => {
		const database = await startPostgresTestDatabase(
			"executor-reserve-upgrade",
		);
		const client = postgres(database.databaseUrl, { max: 1 });
		const folder = await mkdtemp(resolve(tmpdir(), "platform-through-0091-"));
		try {
			const sourceFolder = resolve(
				import.meta.dirname,
				"../../../migrations/platform",
			);
			await cp(sourceFolder, folder, { recursive: true });
			const journalPath = resolve(folder, "meta/_journal.json");
			const journal = JSON.parse(await readFile(journalPath, "utf8"));
			journal.entries = journal.entries.filter(
				(entry: { idx: number }) => entry.idx <= 91,
			);
			expect(journal.entries.at(-1)).toMatchObject({
				idx: 91,
				tag: "0091_connection_host_supplies",
			});
			await writeFile(journalPath, JSON.stringify(journal));
			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
				migrationsFolder: folder,
			});
			const before =
				await client`select hash, created_at from platform_migrations.history order by id`;
			await client`insert into platform.session_sandbox_reserves
				(sandbox_id, session_id, agent_id, namespace, profile_digest, profile, status, operations,
				 delivery_fence, expires_at, created_at, updated_at)
				values ('00000000-0000-4000-8000-000000000092', 'session-0092', 'agent', 'reserve-test',
				 'digest', '{}', 'ready', '[]', 1, clock_timestamp(), clock_timestamp(), clock_timestamp())`;
			expect(
				await client`select to_regclass('platform.session_sandbox_executor_promotions') as relation`,
			).toEqual([{ relation: null }]);

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			const after =
				await client`select hash, created_at from platform_migrations.history order by id`;
			expect(after.slice(0, before.length)).toEqual(before);
			expect(after.slice(before.length)).toEqual(
				migrations.slice(before.length).map((migration) => ({
					hash: migration.hash,
					created_at: String(migration.folderMillis),
				})),
			);
			expect(
				await client`select status, executor_startup from platform.session_sandbox_reserves`,
			).toEqual([{ status: "ready", executor_startup: null }]);
			expect(
				await client`select count(*)::int as count from platform.session_sandbox_executor_promotions`,
			).toEqual([{ count: 0 }]);
		} finally {
			await client.end();
			await database.stop();
			await rm(folder, { recursive: true, force: true });
		}
	}, 120_000);

	// #4315 PR-Agent: a pin released before 0096 has no release request; the
	// migration backfills one so the new rule constraint holds for history.
	it("upgrades released 0095 principal pins to the 0096 pin rules without failing", async () => {
		const database = await startPostgresTestDatabase("principal-pin-upgrade");
		const client = postgres(database.databaseUrl, { max: 1 });
		const folder = await mkdtemp(resolve(tmpdir(), "platform-through-0095-"));
		try {
			const sourceFolder = resolve(
				import.meta.dirname,
				"../../../migrations/platform",
			);
			await cp(sourceFolder, folder, { recursive: true });
			const journalPath = resolve(folder, "meta/_journal.json");
			const journal = JSON.parse(await readFile(journalPath, "utf8"));
			journal.entries = journal.entries.filter(
				(entry: { idx: number }) => entry.idx <= 95,
			);
			expect(journal.entries.at(-1)).toMatchObject({
				idx: 95,
				tag: "0095_connection_manual_permit",
			});
			await writeFile(journalPath, JSON.stringify(journal));
			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
				migrationsFolder: folder,
			});
			await client`insert into platform.connection_principal_pins
				(id, issuer, principal_id, user_id, policy_ref, policy_revision, released_at, revision)
				values ('pin-released', 'https://connection.test/', 'principal-a', 'alice',
					'consistency-exception-v1', 'r1', '2026-11-01T00:00:00Z', 2),
				('pin-active', 'https://connection.test/', 'principal-a', 'bob',
					'consistency-exception-v1', 'r1', null, 1)`;

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			expect(
				await client`select id, revision::int, verification_state, rule_revision::int,
					release_requested_at = released_at as requested_at_release,
					release_requested_at is null as not_requested, release_reason,
					release_actor_id, release_reference, released_at is not null as released
					from platform.connection_principal_pins order by id`,
			).toEqual([
				{
					id: "pin-active",
					revision: 1,
					verification_state: "pending",
					rule_revision: 1,
					requested_at_release: null,
					not_requested: true,
					release_reason: null,
					release_actor_id: null,
					release_reference: null,
					released: false,
				},
				{
					id: "pin-released",
					revision: 2,
					verification_state: "pending",
					rule_revision: 1,
					requested_at_release: true,
					not_requested: false,
					release_reason: "administrator",
					release_actor_id: "platform-migration",
					release_reference: "migration:0096_connection_principal_pin_rules",
					released: true,
				},
			]);
			// The constraint still refuses a released pin without a request afterwards.
			await expect(
				client`update platform.connection_principal_pins
					set release_requested_at=null, release_reason=null, release_actor_id=null,
						release_reference=null where id='pin-released'`,
			).rejects.toMatchObject({
				constraint_name: "connection_principal_pin_rules",
			});
		} finally {
			await client.end();
			await database.stop();
			await rm(folder, { recursive: true, force: true });
		}
	}, 120_000);

	it("upgrades the main 0023 history to application targets without rewriting it", async () => {
		const database = await startPostgresTestDatabase(
			"migration-0023-application-targets",
		);
		const client = postgres(database.databaseUrl, { max: 1 });
		try {
			await client.unsafe(`CREATE SCHEMA platform_migrations;
					CREATE TABLE platform_migrations.history
					(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
			for (const migration of migrations.slice(0, 24)) {
				for (const statement of migration.sql) await client.unsafe(statement);
				await client`insert into platform_migrations.history (hash, created_at)
						values (${migration.hash}, ${migration.folderMillis})`;
			}
			const before = await client`
					select id, hash, created_at
					from platform_migrations.history
					order by id
				`;
			expect(before).toHaveLength(24);
			expect(
				(
					await client`
							select table_name from information_schema.tables
							where table_schema = 'platform' and table_name = 'browser_sessions'
						`
				).map((row) => row.table_name),
			).toEqual(["browser_sessions"]);

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});

			const catalog = await readPlatformCatalog(client);
			expect(
				catalog.columns
					.filter((column) =>
						[
							"browser_sessions",
							"agent_principal_grants",
							"platform_applications",
						].includes(column.table_name),
					)
					.map((column) => column.table_name),
			).toEqual(
				expect.arrayContaining([
					"browser_sessions",
					"agent_principal_grants",
					"platform_applications",
				]),
			);
			const after = await client`
					select id, hash, created_at
					from platform_migrations.history
					order by id
				`;
			expect(after).toHaveLength(migrations.length);
			expect(after.slice(0, before.length)).toEqual(before);

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			expect(
				await client`
						select id, hash, created_at
						from platform_migrations.history
						order by id
					`,
			).toEqual(after);
		} finally {
			await client.end();
			await database.stop();
		}
	}, 120_000);

	it("retains an approved Agent and its durable retry history from 0020 through 0024", async () => {
		const database = await startPostgresTestDatabase(
			"migration-0020-retained-agent",
		);
		const client = postgres(database.databaseUrl, { max: 1 });
		try {
			await client.unsafe(`CREATE SCHEMA platform_migrations;
				CREATE TABLE platform_migrations.history
				(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
			for (const migration of migrations.slice(0, 21)) {
				for (const statement of migration.sql) await client.unsafe(statement);
				await client`insert into platform_migrations.history (hash, created_at)
					values (${migration.hash}, ${migration.folderMillis})`;
			}
			await client`insert into platform.agents (id)
				values ('retained_agent')`;
			await client`insert into platform.agent_applications
				(id, agent_id, applicant_id, name, description, trace_id,
					request_id, submitted_at)
				values ('retained_application', 'retained_agent', 'retained_owner',
					'Retained Agent', 'Existing application', 'retained_trace',
					'retained_request', now())`;
			await client`insert into platform.agent_owners
				(agent_id, owner_id, created_at)
				values ('retained_agent', 'retained_owner', now())`;
			await client`insert into platform.agent_configuration_revisions
				(agent_id, revision, source_reference, configuration, created_at)
				values ('retained_agent', 1, 'retained_source',
					${client.json({
						...agentConfigurationConformanceRecordV1,
						agentId: "retained_agent",
						revision: 1,
					} as postgres.JSONValue)},
					now())`;
			await client`insert into platform.audit_events
				(id, trace_id, request_id, agent_id, actor_type, actor_id,
					action, target_type, target_id, outcome)
				values ('retained_audit', 'retained_trace', 'retained_request',
					'retained_agent', 'user', 'retained_owner', 'agent.created',
					'agent', 'retained_agent', 'succeeded')`;
			const approvalCommand = {
				schemaVersion: 1 as const,
				command: "approve_application" as const,
				applicationId: "retained_application",
				expectedRevision: 0,
				idempotencyKey: "retained-approval",
				traceId: "retained_approval_trace",
				requestId: "retained_approval_request",
			};
			const administrator = {
				schemaVersion: 1 as const,
				userId: "retained_administrator",
				accountStatus: "active" as const,
				organizationIds: [],
				isAdministrator: true,
			};
			const transaction = new builtStore.PostgresAgentManagementTransactionV1({
				databaseUrl: database.databaseUrl,
			});
			let approvalResult: unknown;
			try {
				const decision = await createAgentManagementV1(
					transaction,
				).executeManagementCommand(approvalCommand, administrator);
				expect(decision.outcome).toBe("accepted");
				if (decision.outcome !== "accepted")
					throw new Error("Expected the legacy Web approval to be accepted");
				approvalResult = decision.result;
			} finally {
				await transaction.close();
			}

			const readRetained = async () => ({
				agents: await client`select id, current_configuration_revision
					from platform.agents where id = 'retained_agent'`,
				applications: await client`select id, agent_id, applicant_id, status,
					management_revision, approval_revision, desired_state, workload_revision,
					fence, submitted_at
					from platform.agent_applications where id = 'retained_application'`,
				owners: await client`select agent_id, owner_id, created_at
					from platform.agent_owners where agent_id = 'retained_agent'`,
				configurations:
					await client`select agent_id, revision, source_reference,
						configuration, created_at from platform.agent_configuration_revisions
					where agent_id = 'retained_agent'`,
				audits: await client`select * from platform.audit_events
					where agent_id = 'retained_agent' order by id`,
				managementHistory:
					await client`select * from platform.agent_management_history
					where agent_id = 'retained_agent' order by revision`,
				idempotency: await client`select * from platform.idempotency_records
					where scope_id = 'retained_application' order by id`,
				outbox: await client`select id, scope_type, scope_id, operation,
					payload, status, attempt_count, available_at, lease_owner,
					lease_expires_at, delivery_fence, trace_id, created_at,
					updated_at, request_id from platform.outbox_items
					where scope_id = 'retained_agent' order by id`,
			});
			const before = await readRetained();
			expect(before.applications[0]).toMatchObject({
				status: "creating",
				management_revision: "1",
				approval_revision: "1",
			});
			expect(before.managementHistory).toHaveLength(1);
			expect(before.idempotency).toHaveLength(1);
			expect(before.outbox).toHaveLength(1);
			expect(before.audits).toHaveLength(2);
			const query = new builtStore.PostgresAgentManagementQueryV1({
				databaseUrl: database.databaseUrl,
			});
			let visibleBefore: Awaited<ReturnType<typeof query.getApplication>>;
			try {
				visibleBefore = await query.getApplication(
					{ kind: "applicant", applicantId: "retained_owner" },
					"retained_application",
				);
			} finally {
				await query.close();
			}
			expect(visibleBefore).toBeDefined();
			const previousHistory = await client`
				select id, hash, created_at from platform_migrations.history order by id`;
			expect(previousHistory).toHaveLength(21);

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			const upgradedHistory = await client`
				select id, hash, created_at from platform_migrations.history order by id`;
			expect(upgradedHistory.slice(0, previousHistory.length)).toEqual(
				previousHistory,
			);
			expect(upgradedHistory).toHaveLength(migrations.length);
			expect(await readRetained()).toEqual(before);
			const upgradedQuery = new builtStore.PostgresAgentManagementQueryV1({
				databaseUrl: database.databaseUrl,
			});
			try {
				expect(
					await upgradedQuery.getApplication(
						{ kind: "applicant", applicantId: "retained_owner" },
						"retained_application",
					),
				).toEqual(visibleBefore);
				expect(
					await upgradedQuery.getApplication(
						{ kind: "applicant", applicantId: "other_user" },
						"retained_application",
					),
				).toBeUndefined();
			} finally {
				await upgradedQuery.close();
			}
			const upgradedTransaction =
				new builtStore.PostgresAgentManagementTransactionV1({
					databaseUrl: database.databaseUrl,
				});
			try {
				await expect(
					createAgentManagementV1(upgradedTransaction).executeManagementCommand(
						approvalCommand,
						administrator,
					),
				).resolves.toEqual({
					outcome: "replayed",
					result: approvalResult,
					writePlan: null,
				});
				expect(await readRetained()).toEqual(before);
			} finally {
				await upgradedTransaction.close();
			}
			expect(
				await client`select principal_type, principal_id, grant_type,
					authorization_revision from platform.agent_principal_grants
					where agent_id = 'retained_agent' order by grant_type`,
			).toEqual(
				["manage", "use"].map((grant_type) => ({
					principal_type: "user",
					principal_id: "retained_owner",
					grant_type,
					authorization_revision: "legacy:retained_agent",
				})),
			);
			expect(
				await client`select id from platform.platform_applications`,
			).toEqual([]);

			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			expect(
				await client`select id, hash, created_at
				from platform_migrations.history order by id`,
			).toEqual(upgradedHistory);
			expect(await readRetained()).toEqual(before);
		} finally {
			await client.end();
			await database.stop();
		}
	}, 120_000);

	it("preserves an applied 0024 creating/null row without approving or scheduling it", async () => {
		const database = await startPostgresTestDatabase(
			"migration-0024-creating-null",
		);
		const client = postgres(database.databaseUrl, { max: 1 });
		const workload = builtStore.openPostgresWorkloadReconciliationStoreV1({
			databaseUrl: database.databaseUrl,
		});
		try {
			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			await client`insert into platform.agents (id)
				values ('historical_creating')`;
			await client`insert into platform.agent_applications
				(id, agent_id, applicant_id, name, description, trace_id, request_id,
					submitted_at, status, management_revision, approval_revision,
					desired_state, workload_revision, fence)
				values ('historical_application', 'historical_creating',
					'historical_owner', 'Historical Agent', 'Controlled historical state',
					'historical_trace', 'historical_request', now(), 'creating', 1,
					null, 'running', 1, 1)`;
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
				values ('historical_creating', 'historical_owner', now())`;
			const readState = () => client`
				select status, management_revision, approval_revision, desired_state,
					workload_revision, fence from platform.agent_applications
				where id = 'historical_application'`;
			const before = await readState();
			const history = await client`
				select id, hash, created_at from platform_migrations.history order by id`;
			await builtStore.migratePlatformDatabase({
				databaseUrl: database.databaseUrl,
			});
			expect(await readState()).toEqual(before);
			expect(before[0]?.approval_revision).toBeNull();
			expect(
				await client`select id, hash, created_at
					from platform_migrations.history order by id`,
			).toEqual(history);
			await expect(
				workload.runNext("historical-worker", async () => {
					throw new Error("Historical row must not be scheduled");
				}),
			).resolves.toBe("idle");
			expect(await readState()).toEqual(before);
			expect(
				await client`select revision from platform.agent_management_history
					where agent_id = 'historical_creating'`,
			).toEqual([]);
			expect(
				await client`select id from platform.audit_events
					where agent_id = 'historical_creating'`,
			).toEqual([]);
			expect(
				await client`select id from platform.outbox_items
					where scope_id = 'historical_creating'`,
			).toEqual([]);
		} finally {
			await workload.close();
			await client.end();
			await database.stop();
		}
	}, 120_000);

	it.each(["file-authority", "configuration-v2", "task-integrity"] as const)(
		"upgrades the existing %s migration history without losing either schema",
		async (history) => {
			const database = await startPostgresTestDatabase("migration-branches");
			const client = postgres(database.databaseUrl, { max: 1 });
			try {
				await client.unsafe(`CREATE SCHEMA platform_migrations;
					CREATE TABLE platform_migrations.history
					(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
				const legacy =
					history === "file-authority"
						? migrations.slice(0, 14)
						: history === "configuration-v2"
							? migrations.slice(0, 15)
							: migrations.slice(0, 20);
				for (const migration of legacy) {
					for (const statement of migration.sql) await client.unsafe(statement);
					await client`insert into platform_migrations.history (hash, created_at)
						values (${migration.hash}, ${migration.folderMillis})`;
				}
				const previousHistory =
					await client`select * from platform_migrations.history order by id`;
				await builtStore.migratePlatformDatabase({
					databaseUrl: database.databaseUrl,
				});
				const upgraded = await readPlatformCatalog(client);
				expect(
					upgraded.columns.filter((column) => column.table_name === "files"),
				).not.toHaveLength(0);
				expect(
					upgraded.checks.find(
						(check) =>
							check.constraint_name === "agent_configuration_identity_matches",
					)?.definition,
				).toContain("'2'::jsonb");
				const upgradedHistory =
					await client`select * from platform_migrations.history order by id`;
				expect(upgradedHistory.slice(0, previousHistory.length)).toEqual(
					previousHistory,
				);
				expect(upgradedHistory).toHaveLength(migrations.length);
				await builtStore.migratePlatformDatabase({
					databaseUrl: database.databaseUrl,
				});
				expect(await readPlatformCatalog(client)).toEqual(upgraded);
				expect(
					await client`select * from platform_migrations.history order by id`,
				).toEqual(upgradedHistory);
			} finally {
				await client.end();
				await database.stop();
			}
		},
		120_000,
	);

	it("applies, replays, and enforces the authored infrastructure schema", async () => {
		await Promise.all([
			builtStore.migratePlatformDatabase({ databaseUrl }),
			builtStore.migratePlatformDatabase({ databaseUrl }),
		]);
		const client = postgres(databaseUrl, { max: 1 });
		try {
			const serverVersion = await client`show server_version`;
			expect(String(serverVersion[0]?.server_version ?? "")).toMatch(/^16\./);

			const migrationHistory = await client`
					select id, hash, created_at
					from platform_migrations.history
					order by id
				`;
			expect(migrationHistory).toHaveLength(migrations.length);

			const migratedColumns = await client`
					select table_name, array_agg(column_name order by ordinal_position) as columns
					from information_schema.columns
					where table_schema = 'platform'
					group by table_name
					order by table_name
				`;
			const actualTables = Object.fromEntries(
				migratedColumns.map((row) => [row.table_name, row.columns]),
			);
			const authoredTables = Object.fromEntries(
				platformInfrastructureTables.map((table) => {
					const config = getTableConfig(table);
					const columns = config.columns.map((column) => column.name);
					const acceptedHostIndex = columns.indexOf(
						"accepted_original_host_session_ref",
					);
					// 0058 appends this column; retain the exact order of every older column.
					if (
						config.name === "conversation_executions" &&
						acceptedHostIndex >= 0
					) {
						columns.splice(acceptedHostIndex, 1);
						const unknownSinceIndex = columns.indexOf("unknown_since");
						// 0064 appends unknown_since after it (#3373).
						if (unknownSinceIndex >= 0)
							columns.splice(
								unknownSinceIndex,
								0,
								"accepted_original_host_session_ref",
							);
						else columns.push("accepted_original_host_session_ref");
					}
					// 0110 appends provider-backed key metadata after the historical created_at column.
					if (config.name === "relay_key_versions") {
						const createdAtIndex = columns.indexOf("created_at");
						if (createdAtIndex >= 0) {
							columns.splice(createdAtIndex, 1);
							columns.splice(columns.indexOf("service_id"), 0, "created_at");
						}
					}
					return [config.name, columns];
				}),
			);
			expect(actualTables).toEqual(authoredTables);

			const authoredChecks = platformInfrastructureTables
				.flatMap((table) =>
					getTableConfig(table).checks.map((check) => check.name),
				)
				.toSorted();
			expect(authoredChecks).not.toContain("agent_application_initial_status");
			const migratedChecks = await client`
					select c.conname as constraint_name
					from pg_constraint c
					join pg_class t on t.oid = c.conrelid
					join pg_namespace n on n.oid = t.relnamespace
					where n.nspname = 'platform' and c.contype = 'c'
					order by c.conname
				`;
			expect(migratedChecks.map((row) => row.constraint_name)).toEqual(
				authoredChecks,
			);

			const authoredIndexes = platformInfrastructureTables
				.flatMap((table) => {
					const config = getTableConfig(table);
					return [
						...config.indexes.map((index) => index.config.name),
						...config.uniqueConstraints.map((constraint) => constraint.name),
						...config.columns
							.filter((column) => column.isUnique)
							.map((column) => column.uniqueName),
					];
				})
				.toSorted();
			const migratedIndexes = await client`
					select indexes.indexname
					from pg_indexes indexes
					join pg_class index_class on index_class.relname = indexes.indexname
					join pg_namespace namespace on namespace.oid = index_class.relnamespace
					join pg_index metadata on metadata.indexrelid = index_class.oid
					where indexes.schemaname = 'platform'
						and namespace.nspname = 'platform'
						and not metadata.indisprimary
					order by indexes.indexname
				`;
			expect(migratedIndexes.map((row) => row.indexname)).toEqual(
				authoredIndexes,
			);

			const authoredForeignKeys = platformInfrastructureTables
				.flatMap((table) =>
					getTableConfig(table).foreignKeys.map((foreignKey) =>
						foreignKey.getName(),
					),
				)
				.map((name) =>
					name ===
					"workspace_snapshot_bindings_snapshot_id_workspace_snapshots_id_fk"
						? "workspace_snapshot_bindings_snapshot_id_workspace_snapshots_id_"
						: name ===
								"template_publication_catalog_publication_id_template_publications_id_fk"
							? "template_publication_catalog_publication_id_template_publicatio"
							: name ===
									"template_publication_nonces_publication_id_template_publications_id_fk"
								? "template_publication_nonces_publication_id_template_publication"
								: name ===
										"template_publication_targets_publication_id_template_publications_id_fk"
									? "template_publication_targets_publication_id_template_publicatio"
									: name ===
											"personal_relay_selections_service_id_service_revision_external_service_versions_id_revision_fk"
										? "personal_relay_selections_service_id_service_revision_external_"
										: name ===
												"relay_key_versions_service_id_service_revision_external_service_versions_id_revision_fk"
											? "relay_key_versions_service_id_service_revision_external_service"
											: name,
				)
				.toSorted();
			const migratedForeignKeys = await client`
					select c.conname as constraint_name
					from pg_constraint c
					join pg_class t on t.oid = c.conrelid
					join pg_namespace n on n.oid = t.relnamespace
					where n.nspname = 'platform' and c.contype = 'f'
					order by c.conname
				`;
			expect(migratedForeignKeys.map((row) => row.constraint_name)).toEqual(
				authoredForeignKeys,
			);

			const migratedEnumValues = await client`
					select t.typname, array_agg(e.enumlabel order by e.enumsortorder) as values
					from pg_type t
					join pg_enum e on e.enumtypid = t.oid
					join pg_namespace n on n.oid = t.typnamespace
					where n.nspname = 'platform'
					group by t.typname
					order by t.typname
				`;
			expect(
				Object.fromEntries(
					migratedEnumValues.map((row) => [row.typname, row.values]),
				),
			).toEqual({
				agent_availability_target_type: [
					...platformStatusValues.agentAvailabilityTargetType,
				],
				agent_desired_state: [...platformStatusValues.agentDesiredState],
				agent_failure_code: [...platformStatusValues.agentFailureCode],
				agent_management_operation: [
					...platformStatusValues.agentManagementOperation,
				],
				agent_management_status: [
					...platformStatusValues.agentManagementStatus,
				],
				agent_management_subject_type: [
					...platformStatusValues.agentManagementSubjectType,
				],
				agent_service_availability: [
					...platformStatusValues.agentServiceAvailability,
				],
				audit_outcome: [...platformStatusValues.auditOutcome],
				conversation_execution_status: [
					...platformStatusValues.conversationExecutionStatus,
				],
				conversation_message_status: [
					...platformStatusValues.conversationMessageStatus,
				],
				conversation_status: [...platformStatusValues.conversationStatus],
				conversation_stop_status: [
					...platformStatusValues.conversationStopStatus,
				],
				idempotency_status: [...platformStatusValues.idempotencyStatus],
				outbox_status: [...platformStatusValues.outboxStatus],
				secret_key_rotation_state: [
					...platformStatusValues.secretKeyRotationState,
				],
			});

			const catalogBeforeReplay = await readPlatformCatalog(client);
			await builtStore.migratePlatformDatabase({ databaseUrl });
			const catalogAfterReplay = await readPlatformCatalog(client);
			expect(catalogAfterReplay).toEqual(catalogBeforeReplay);
			const replayedHistory = await client`
					select id, hash, created_at
					from platform_migrations.history
					order by id
				`;
			expect(replayedHistory).toEqual(migrationHistory);

			const connectionObjects = await client`
					select table_schema, table_name
					from information_schema.tables
					where table_schema like 'connection%'
				`;
			expect(connectionObjects).toEqual([]);

			const auditColumns = actualTables.audit_events as string[];
			expect(auditColumns).toEqual([
				"id",
				"trace_id",
				"actor_type",
				"actor_id",
				"action",
				"target_type",
				"target_id",
				"outcome",
				"occurred_at",
				"request_id",
				"agent_id",
				"details",
			]);

			const forbiddenObjects = await client`
					select table_name as object_name
					from information_schema.tables
					where table_schema = 'platform'
					and table_name ~ '(connection|kubernetes|credential)'
					union all
				select table_name || '.' || column_name
				from information_schema.columns
				where table_schema = 'platform'
					and column_name ~ '(connection|kubernetes|credential|message_body)'
				`;
			// Platform-owned WeCom transport leases and channel ciphertext are not Connection Provider credentials.
			// The Owner manual association holds only the Consumer service credential as ADR 0002
			// ciphertext plus a reuse fingerprint (Spec §13.5.3 exception), never Provider credentials.
			// The §13.5.1 exception pins and their receipts hold only non-secret Principal ids
			// and the Host's candidate facts; the §13.5.6 install permits hold only
			// references, digests, the non-secret binding and their expiry.
			// Recovery observations use Store and publication IDs. No connection identity is stored.
			expect(forbiddenObjects.map((row) => row.object_name).sort()).toEqual([
				"api_credential_delivery_grants",
				"connection_association_generations",
				"connection_consumer_disables",
				"connection_consumer_registrations",
				// §13.5.7 archives authenticated revocation facts for the original installation.
				"connection_historical_revocation_receipts",
				"connection_historical_revocation_trust",
				"connection_host_supplies",
				"connection_installation_authorizations",
				"connection_installation_commands",
				"connection_machine_client_bindings",
				"connection_manual_associations",
				"connection_manual_associations.connection_agent_id",
				"connection_manual_associations.credential_ciphertext",
				"connection_manual_associations.credential_fingerprint",
				"connection_manual_install_permits",
				"connection_manual_installations",
				"connection_manual_installations.connection_agent_id",
				"connection_principal_pin_receipts",
				"connection_principal_pins",
				// §9.2.3: write-only, origin- and version-bound Adapter service envelope.
				"external_service_versions.credential",
				"platform_api_credentials",
				"platform_api_credentials.credential_hash",
				"wecom_connections",
				"wecom_receipts.connection_authorization_fact",
				"wecom_receipts.connection_bot_id",
				"wecom_receipts.connection_fence",
				"wecom_setup_sessions.encrypted_credential",
			]);

			await expectConstraintFailure(
				client`
						insert into platform.outbox_items
							(id, scope_type, scope_id, operation, payload, delivery_fence, trace_id)
						values
							('', 'agent', 'agent_01', 'reconcile', '{}', 0, 'trace_01')
					`,
				"outbox_id_non_empty",
			);
			await expectConstraintFailure(
				client`
						insert into platform.outbox_items
							(id, scope_type, scope_id, operation, payload, delivery_fence, trace_id)
						values
							('outbox_01', 'agent', 'agent_01', 'reconcile', '{}', -1, 'trace_01')
					`,
				"outbox_delivery_fence_non_negative",
			);
			await expectConstraintFailure(
				client`
						insert into platform.outbox_items
							(id, scope_type, scope_id, operation, payload, trace_id, request_id)
						values
							('outbox empty request', 'agent', 'agent_01', 'reconcile', '{}', 'trace_01', '')
					`,
				"outbox_request_id_non_empty",
			);
			await expectConstraintFailure(
				client`
						insert into platform.audit_events
							(id, trace_id, request_id, agent_id, actor_type, actor_id,
								action, target_type, target_id, outcome)
						values
							('audit empty request', 'trace_01', '', 'agent_01', 'user',
								'user_01', 'application.submit', 'agent_application',
								'application_01', 'succeeded')
					`,
				"audit_request_id_non_empty",
			);
			await expectConstraintFailure(
				client`
						insert into platform.audit_events
							(id, trace_id, request_id, agent_id, actor_type, actor_id,
								action, target_type, target_id, outcome)
						values
							('audit empty agent', 'trace_01', 'request_01', '', 'user',
								'user_01', 'application.submit', 'agent_application',
								'application_01', 'succeeded')
					`,
				"audit_agent_id_non_empty",
			);
			await expectConstraintFailure(
				client`
						insert into platform.idempotency_records
							(id, scope_type, scope_id, actor_id, command_type, idempotency_key, request_digest)
						values
							('idem_01', 'agent', 'agent_01', 'user_01', 'create', 'invalid key', ${"a".repeat(64)})
					`,
				"idempotency_key_format",
			);

			await client`
					insert into platform.agents
						(id, current_configuration_revision)
					values
						('agent revision constraints', 1)
				`;
			await expectConstraintFailure(
				client`
						insert into platform.agent_applications
							(id, agent_id, applicant_id, name, description, trace_id,
								request_id, submitted_at)
						values
							('application empty request', 'agent revision constraints',
								'user_01', 'Agent', 'Description', 'trace_01', '', now())
					`,
				"agent_application_request_id_non_empty",
			);
			await expectConstraintFailure(
				client`
						insert into platform.agent_configuration_revisions
							(agent_id, revision, source_reference, created_at)
						values
							('agent revision constraints', 0, 'source opaque', now())
					`,
				"agent_configuration_revision_number_safe",
			);
			await client`
					insert into platform.agent_configuration_revisions
						(agent_id, revision, source_reference, created_at)
					values
						('agent revision constraints', 1, 'source opaque', now())
				`;
			await expectConstraintFailure(
				client`
						insert into platform.agent_configuration_revisions
							(agent_id, revision, source_reference, created_at)
						values
							('agent revision constraints', 1, 'source duplicate', now())
					`,
				"agent_configuration_revisions_agent_id_revision_pk",
			);
			await expectConstraintFailure(
				client`
						insert into platform.agent_applications
							(id, agent_id, applicant_id, name, description, status,
								trace_id, request_id, submitted_at)
						values
							('application invalid state', 'agent revision constraints',
								'user_01', 'Agent', 'Description', 'available',
								'trace_01', 'request_01', now())
				`,
				"agent_application_management_state_valid",
			);
			await expectConstraintFailure(
				client`
						insert into platform.agent_configuration_revisions
							(agent_id, revision, source_reference, configuration, created_at)
						values
							('agent revision constraints', 2, 'source canonical',
								${client.json({
									schemaVersion: 1,
									agentId: "other_agent",
									revision: 2,
								})}, now())
				`,
				"agent_configuration_identity_matches",
			);

			const maximumRevision = Number.MAX_SAFE_INTEGER;
			await client`
					insert into platform.agents
						(id, current_configuration_revision, authorization_revision)
					values ('agent maximum revision', ${maximumRevision}, 'authorization_1')
			`;
			await client`
					insert into platform.agent_applications
						(id, agent_id, applicant_id, name, description, status,
							management_revision, approval_revision, service_availability,
							desired_state, workload_revision, fence, trace_id, request_id,
							submitted_at)
					values
						('application maximum revision', 'agent maximum revision',
							'user_01', 'Agent', 'Description', 'available',
							${maximumRevision}, ${maximumRevision}, 'ready', 'running',
							${maximumRevision}, ${maximumRevision}, 'trace_01', 'request_01',
							now())
			`;
			await client`
					insert into platform.agent_configuration_revisions
						(agent_id, revision, source_reference, configuration, created_at)
					values
						('agent maximum revision', ${maximumRevision}, 'source canonical',
							${client.json({
								schemaVersion: 1,
								agentId: "agent maximum revision",
								revision: maximumRevision,
							})}, now())
			`;
			for (const [statement, constraint] of [
				[
					"update platform.agents set current_configuration_revision = 9007199254740992 where id = 'agent maximum revision'",
					"agent_configuration_revision_safe",
				],
				[
					"update platform.agent_applications set management_revision = 9007199254740992 where id = 'application maximum revision'",
					"agent_application_management_revision_safe",
				],
				[
					"update platform.agent_applications set approval_revision = 9007199254740992 where id = 'application maximum revision'",
					"agent_application_approval_revision_safe",
				],
				[
					"update platform.agent_applications set workload_revision = 9007199254740992 where id = 'application maximum revision'",
					"agent_application_workload_revision_safe",
				],
				[
					"update platform.agent_applications set fence = 9007199254740992 where id = 'application maximum revision'",
					"agent_application_fence_safe",
				],
				[
					"insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, created_at) values ('agent maximum revision', 9007199254740992, 'source overflow', now())",
					"agent_configuration_revision_number_safe",
				],
				[
					"insert into platform.agent_management_history (agent_id, revision, application_id, subject_type, subject_id, operation, from_status, to_status, occurred_at) values ('agent maximum revision', 9007199254740992, 'application maximum revision', 'agent', 'agent maximum revision', 'stop_agent', 'available', 'stopped', now())",
					"agent_management_history_revision_safe",
				],
			] as const) {
				await expectConstraintFailure(client.unsafe(statement), constraint);
			}

			await client`
					insert into platform.persisted_events
						(event_id, stream_id, sequence, stream_cursor, event_type, payload, trace_id)
					values
						('event_01', 'stream_01', 0, 0, 'started', '{}', 'trace_01')
				`;
			await expectConstraintFailure(
				client`
						insert into platform.persisted_events
							(event_id, stream_id, sequence, stream_cursor, event_type, payload, trace_id)
						values
							('event_02', 'stream_01', 1, 0, 'progress', '{}', 'trace_01')
					`,
				"persisted_event_stream_cursor_unique",
			);
		} finally {
			await client.end();
		}
	}, 120_000);

	it("requires an explicit supported task authorization boundary version", async () => {
		await builtStore.migratePlatformDatabase({ databaseUrl });
		const client = postgres(databaseUrl, { max: 1 });
		try {
			await client`
				insert into platform.conversations
					(id, agent_id, actor_id, channel_id, status, session_generation,
					 authorization_revision)
				values ('boundary-conversation', 'agent-a', 'actor-a', 'web', 'ready', 1,
					'authorization-1')
			`;
			await client`
				insert into platform.conversation_executions
					(execution_id, conversation_id, agent_id, actor_id, channel_id,
					 turn_id, status, session_generation, authorization_revision, created_at)
				values ('boundary-execution', 'boundary-conversation', 'agent-a', 'actor-a',
					'web', 'boundary-turn', 'completed', 1, 'authorization-1', now())
			`;
			await client`
				insert into platform.task_authorization_records (id, execution_id, boundary)
				values ('boundary-authorization', 'boundary-execution',
					${client.json({ schemaVersion: 1 })})
			`;
			for (const boundary of [
				{},
				{ schemaVersion: null },
				{ schemaVersion: 2 },
				{ schemaVersion: "1" },
				"1",
				1,
				true,
				[],
				[{ schemaVersion: 1 }],
			]) {
				await expectConstraintFailure(
					client`
						update platform.task_authorization_records set boundary = ${client.json(boundary)}
						where id = 'boundary-authorization'
					`,
					"task_authorization_boundary_version",
				);
			}
			await expectConstraintFailure(
				client`
					update platform.task_authorization_records set boundary = 'null'::jsonb
					where id = 'boundary-authorization'
				`,
				"task_authorization_boundary_version",
			);
			expect(
				await client`
				select boundary from platform.task_authorization_records
				where id = 'boundary-authorization'
			`,
			).toEqual([{ boundary: { schemaVersion: 1 } }]);
		} finally {
			await client.end();
		}
	});

	it("keeps task controls and generation tombstones bound to the original execution", async () => {
		await builtStore.migratePlatformDatabase({ databaseUrl });
		const client = postgres(databaseUrl, { max: 1 });
		try {
			for (const suffix of ["a", "b"]) {
				await client`
					insert into platform.conversations
						(id, agent_id, actor_id, channel_id, status, session_generation,
						 authorization_revision)
					values (${`integrity-conversation-${suffix}`}, ${`agent-${suffix}`},
						${`actor-${suffix}`}, 'web', 'ready', 1, 'authorization-1')
				`;
				await client`
					insert into platform.conversation_executions
						(execution_id, conversation_id, agent_id, actor_id, channel_id,
						 turn_id, status, session_generation, authorization_revision, created_at)
					values (${`integrity-execution-${suffix}`},
						${`integrity-conversation-${suffix}`}, ${`agent-${suffix}`},
						${`actor-${suffix}`}, 'web', ${`turn-${suffix}`}, 'completed', 1,
						'authorization-1', now())
				`;
				await client`
					insert into platform.task_authorization_records (id, execution_id, boundary)
					values (${`integrity-authorization-${suffix}`},
						${`integrity-execution-${suffix}`}, ${client.json({ schemaVersion: 1 })})
				`;
				await client`
					insert into platform.task_control_records
						(id, execution_id, authorization_record_id, reason)
					values (${`integrity-control-${suffix}`}, ${`integrity-execution-${suffix}`},
						${`integrity-authorization-${suffix}`}, 'generation_isolation')
				`;
			}
			const originalControls = await client`
				select id, execution_id, authorization_record_id
				from platform.task_control_records
				where id in ('integrity-control-a', 'integrity-control-b') order by id
			`;
			expect(originalControls).toHaveLength(2);
			await expectConstraintFailure(
				client`
					update platform.task_control_records
					set authorization_record_id = 'integrity-authorization-b'
					where id = 'integrity-control-a'
				`,
				"task_control_authorization_execution_fk",
			);
			expect(
				await client`
					select id, execution_id, authorization_record_id
					from platform.task_control_records
					where id in ('integrity-control-a', 'integrity-control-b') order by id
				`,
			).toEqual(originalControls);

			await client`
				insert into platform.conversation_generation_tombstones
					(operation_id, conversation_id, session_generation, execution_id, item_id,
					 control_record_id, control_source_id, original_principal, host_session_ref,
					 failure_code)
				values ('integrity-isolation-a', 'integrity-conversation-a', 1,
					'integrity-execution-a', 'integrity-outbox-a', 'integrity-control-a',
					'integrity-source-a', ${client.json({ kind: "user", id: "actor-a" })},
					'integrity-host-a', 'RUNTIME_SESSION_RECOVERY_FAILED')
			`;
			const originalTombstone = await client`
				select * from platform.conversation_generation_tombstones
				where operation_id = 'integrity-isolation-a'
			`;
			expect(originalTombstone).toHaveLength(1);
			await expectConstraintFailure(
				client`
					update platform.conversation_generation_tombstones
					set control_record_id = 'integrity-control-b'
					where operation_id = 'integrity-isolation-a'
				`,
				"conversation_generation_control_execution_fk",
			);
			await expectConstraintFailure(
				client`
					update platform.conversation_generation_tombstones
					set conversation_id = 'integrity-conversation-b'
					where operation_id = 'integrity-isolation-a'
				`,
				"conversation_generation_execution_binding_fk",
			);
			await expectConstraintFailure(
				client`
					update platform.conversation_generation_tombstones
					set session_generation = 2
					where operation_id = 'integrity-isolation-a'
				`,
				"conversation_generation_execution_binding_fk",
			);
			expect(
				await client`
					select * from platform.conversation_generation_tombstones
					where operation_id = 'integrity-isolation-a'
				`,
			).toEqual(originalTombstone);
		} finally {
			await client.end();
		}
	});

	it("upgrades legacy events with source binding and persistence time", async () => {
		const upgradeDatabase = await startPostgresTestDatabase(
			"conversation-event-source-upgrade",
		);
		const upgradeClient = postgres(upgradeDatabase.databaseUrl, { max: 1 });
		try {
			await applyLegacyPlatformMigrations(upgradeClient);
			await upgradeClient`
				insert into platform.conversations
					(id, agent_id, actor_id, channel_id, status, session_generation,
					 authorization_revision)
				values
					('conversation_upgrade', 'agent_upgrade', 'actor_upgrade', 'web',
					 'active', 1, 'authorization_upgrade')
			`;
			await upgradeClient`
				insert into platform.conversation_executions
					(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id,
					 status, session_generation, authorization_revision, created_at)
				values
					('execution_upgrade', 'conversation_upgrade', 'agent_upgrade',
					 'actor_upgrade', 'web', 'turn_upgrade', 'completed', 1,
					 'authorization_upgrade', '2026-09-04T00:00:00.000Z'),
					('execution_decoy', 'conversation_upgrade', 'agent_decoy', 'actor_decoy',
					 'web', 'turn_decoy', 'completed', 1, 'authorization_decoy',
					 '2026-09-04T00:00:00.000Z')
			`;
			await upgradeClient`
				insert into platform.conversation_events
					(event_id, conversation_id, execution_id, adapter_event_key, sequence,
					 conversation_cursor, event_type, event_payload, event_digest,
					 runtime_cursor, occurred_at)
				values
					('event_upgrade', 'conversation_upgrade', 'execution_upgrade',
					 'adapter_upgrade', 1, 1, 'text.delta',
					 ${upgradeClient.json({ type: "text.delta", text: "legacy" })},
					 ${"0".repeat(64)}, 'runtime_upgrade',
					 '2026-09-04T00:00:00.000Z')
			`;
			await upgradeClient`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action,
					 trace_id, request_id, occurred_at, details)
				values
					('audit_command_upgrade', 'conversation_upgrade', 'execution_upgrade',
						 'agent_upgrade', 'actor_upgrade', 'conversation.message.accepted',
						 'trace_upgrade', 'request_upgrade',
						 '2026-09-04T00:00:00.000Z', null),
					('audit_command_upgrade_duplicate', 'conversation_upgrade',
						 'execution_upgrade', 'agent_upgrade', 'actor_upgrade',
						 'conversation.message.accepted', 'trace_upgrade', 'request_upgrade',
						 '2026-09-04T00:00:00.000Z', null),
					('audit_command_decoy', 'conversation_upgrade', 'execution_decoy',
					 'agent_decoy', 'actor_decoy', 'conversation.message.accepted',
					 'trace_upgrade', 'request_upgrade',
					 '2026-09-04T00:00:00.000Z', null),
					('audit_fallback_upgrade', 'conversation_upgrade', null,
					 'agent_upgrade', 'actor_upgrade',
					 'conversation.model_selection.fell_back', 'trace_upgrade',
					 'request_upgrade', '2026-09-04T00:00:00.000Z',
					 ${upgradeClient.json({
							previousModelOptionId: "model_removed",
							previousReasoningLevel: "high",
							modelConfigurationRevision: 2,
							modelOptionId: "model_primary",
							reasoningLevel: "medium",
						})})
			`;

			const sourceMigration = migrations[eventSourceMigrationIndex];
			if (!sourceMigration) throw new Error("Expected source migration");
			for (const statement of sourceMigration.sql) {
				await upgradeClient.unsafe(statement);
			}
			const persistenceMigration =
				migrations[eventPersistenceTimeMigrationIndex];
			if (!persistenceMigration) {
				throw new Error("Expected event persistence-time migration");
			}
			for (const statement of persistenceMigration.sql) {
				await upgradeClient.unsafe(statement);
			}

			expect(
				await upgradeClient`
					select source, runtime_cursor, persisted_at > occurred_at as persisted_later
					from platform.conversation_events
					where event_id = 'event_upgrade'
				`,
			).toEqual([
				{
					source: "runtime",
					runtime_cursor: "runtime_upgrade",
					persisted_later: true,
				},
			]);
			expect(
				await upgradeClient`
					select execution_id, agent_id, actor_id
					from platform.conversation_audit_events
					where id = 'audit_fallback_upgrade'
				`,
			).toEqual([
				{
					execution_id: "execution_upgrade",
					agent_id: "agent_upgrade",
					actor_id: "actor_upgrade",
				},
			]);
		} finally {
			await upgradeClient.end();
			await upgradeDatabase.stop();
		}
	}, 120_000);

	it("rolls back 0009 when a legacy fallback audit has no unique binding", async () => {
		const upgradeDatabase = await startPostgresTestDatabase(
			"conversation-event-source-upgrade-rejection",
		);
		const upgradeClient = postgres(upgradeDatabase.databaseUrl, { max: 1 });
		try {
			await applyLegacyPlatformMigrations(upgradeClient);
			await upgradeClient`
				insert into platform.conversations
					(id, agent_id, actor_id, channel_id, status, session_generation,
					 authorization_revision)
				values
					('conversation_unbound', 'agent_unbound', 'actor_unbound', 'web',
					 'ready', 1, 'authorization_unbound')
			`;
			await upgradeClient`
				insert into platform.conversation_executions
					(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id,
					 status, session_generation, authorization_revision, created_at)
				values
					('execution_unbound_a', 'conversation_unbound', 'agent_unbound',
						 'actor_unbound', 'web', 'turn_unbound_a', 'completed', 1,
						 'authorization_unbound', '2026-09-04T00:00:00.000Z'),
					('execution_unbound_b', 'conversation_unbound', 'agent_unbound',
						 'actor_unbound', 'web', 'turn_unbound_b', 'completed', 1,
						 'authorization_unbound', '2026-09-04T00:00:00.000Z')
			`;
			await upgradeClient`
				insert into platform.conversation_audit_events
					(id, conversation_id, execution_id, agent_id, actor_id, action,
					 trace_id, request_id, occurred_at, details)
				values
					('audit_command_unbound_a', 'conversation_unbound',
						 'execution_unbound_a', 'agent_unbound', 'actor_unbound',
						 'conversation.message.accepted', 'trace_unbound', 'request_unbound',
						 '2026-09-04T00:00:00.000Z', null),
					('audit_command_unbound_b', 'conversation_unbound',
						 'execution_unbound_b', 'agent_unbound', 'actor_unbound',
						 'conversation.message.accepted', 'trace_unbound', 'request_unbound',
						 '2026-09-04T00:00:00.000Z', null),
					('audit_fallback_unbound', 'conversation_unbound', null,
					 'agent_unbound', 'actor_unbound',
					 'conversation.model_selection.fell_back', 'trace_unbound',
					 'request_unbound', '2026-09-04T00:00:00.000Z',
					 ${upgradeClient.json({
							previousModelOptionId: "model_removed",
							previousReasoningLevel: "high",
							modelConfigurationRevision: 2,
							modelOptionId: "model_primary",
							reasoningLevel: "medium",
						})})
			`;
			const sourceMigration = migrations[eventSourceMigrationIndex];
			if (!sourceMigration) throw new Error("Expected source migration");
			await expect(
				upgradeClient.begin(async (transaction) => {
					for (const statement of sourceMigration.sql) {
						await transaction.unsafe(statement);
					}
				}),
			).rejects.toThrow("cannot uniquely bind 1 legacy model fallback audit");
			expect(
				await upgradeClient`
					select count(*)::int as count from information_schema.columns
					where table_schema = 'platform'
						and table_name = 'conversation_events' and column_name = 'source'
				`,
			).toEqual([{ count: 0 }]);
			expect(
				await upgradeClient`
					select execution_id from platform.conversation_audit_events
					where id = 'audit_fallback_unbound'
				`,
			).toEqual([{ execution_id: null }]);
		} finally {
			await upgradeClient.end();
			await upgradeDatabase.stop();
		}
	}, 120_000);
});

const retained = JSON.parse(
	await readFile(
		new URL("../test/fixtures/task28-source-checkpoint.json", import.meta.url),
		"utf8",
	),
) as {
	sourceTail: {
		idx: number;
		when: number;
		tag: string;
		sqlSHA256: string;
	}[];
};

// These SQL files are the immutable frozen migration source, not a deployment
// export. Publication into a temporary journal is confined to this test DB.
describe("approved Platform migration gaps", () => {
	let client: PostgresClient;
	let folder: string;
	let published29Folder: string;
	let journal: {
		entries: {
			idx: number;
			when: number;
			tag: string;
			version: string;
			breakpoints: boolean;
		}[];
	};
	const history = () =>
		client`select id, hash, created_at from platform_migrations.history order by id`;
	const records = async () => ({
		disables: [
			...(await client`select to_jsonb(t)::text as record from platform.platform_user_disables t order by user_id`),
		],
		conversations: [
			...(await client`select to_jsonb(t)::text as record from platform.conversations t order by id`),
		],
		executions: [
			...(await client`select to_jsonb(t)::text as record from platform.conversation_executions t order by execution_id`),
		],
		events: [
			...(await client`select to_jsonb(t)::text as record from platform.conversation_events t order by event_id`),
		],
		idempotency: [
			...(await client`select to_jsonb(t)::text as record from platform.idempotency_records t order by id`),
		],
	});

	async function publish(indices: number[]) {
		for (const source of retained.sourceTail.filter((row) =>
			indices.includes(row.idx),
		)) {
			const sql = await readFile(
				new URL(`../test/fixtures/${source.tag}.sql`, import.meta.url),
				"utf8",
			);
			expect(createHash("sha256").update(sql).digest("hex")).toBe(
				source.sqlSHA256,
			);
			await writeFile(resolve(folder, `${source.tag}.sql`), sql);
			journal.entries.push({
				idx: source.idx,
				when: source.when,
				tag: source.tag,
				version: "7",
				breakpoints: true,
			});
		}
		journal.entries.sort((a, b) => a.idx - b.idx);
		await writeFile(
			resolve(folder, "meta/_journal.json"),
			JSON.stringify(journal),
		);
	}

	async function seedConversation() {
		await client`insert into platform.conversations
			(id, agent_id, actor_id, channel_id, status, session_generation,
				host_session_ref, authorization_revision, last_conversation_cursor)
			values ('gap-conversation', 'gap-agent', 'gap-actor', 'web', 'ready', 3,
				'original-gap-session', 'gap-revision', 1)`;
		await client`insert into platform.conversation_executions
			(execution_id, conversation_id, agent_id, actor_id, channel_id,
				turn_id, status, session_generation, delivery_fence, authorization_revision,
				last_event_sequence, last_runtime_cursor, created_at)
			values ('gap-execution', 'gap-conversation', 'gap-agent', 'gap-actor',
				'web', 'gap-turn', 'completed', 3, 5, 'gap-revision', 1,
				'original-gap-runtime-cursor', now())`;
		await client`insert into platform.conversation_events
			(event_id, conversation_id, execution_id, adapter_event_key, sequence,
				conversation_cursor, event_type, event_payload, event_digest,
				source, runtime_cursor, occurred_at, persisted_at)
			values ('gap-event', 'gap-conversation', 'gap-execution', 'gap-adapter-event',
				1, 1, 'text.delta', '{"type":"text.delta","text":"controlled-gap-event"}'::jsonb,
				${"b".repeat(64)}, 'runtime', 'original-gap-runtime-cursor',
				'2026-09-30T00:00:00.123456Z', '2026-09-30T00:00:00.234567Z')`;
		await client`insert into platform.idempotency_records
			(id, scope_type, scope_id, actor_id, command_type, idempotency_key,
				request_digest, status, result)
			values ('gap-retry', 'conversation', 'gap-conversation', 'gap-actor',
				'message', 'gap-key', ${"a".repeat(64)}, 'completed',
				'{"executionId":"gap-execution"}'::jsonb)`;
	}

	beforeEach(async () => {
		client = postgres(databaseUrl, { max: 1 });
		// This file's isolated test database is never the retained acceptance PG.
		await client`drop schema if exists platform_reclamation_read cascade`;
		await client`drop schema if exists platform cascade`;
		await client`drop schema if exists platform_migrations cascade`;
		folder = await mkdtemp(resolve(tmpdir(), "agent-infra-approved-gap-"));
		await cp(
			resolve(import.meta.dirname, "../../../migrations/platform"),
			folder,
			{
				recursive: true,
			},
		);
		journal = JSON.parse(
			await readFile(resolve(folder, "meta/_journal.json"), "utf8"),
		);
		// Preserve this suite's actual29 publication scenario after default adds30.
		journal.entries = journal.entries.filter((row) => row.idx <= 29);
		await writeFile(
			resolve(folder, "meta/_journal.json"),
			JSON.stringify(journal),
		);
		published29Folder = await mkdtemp(
			resolve(tmpdir(), "agent-infra-published29-"),
		);
		await cp(folder, published29Folder, { recursive: true });
		expect(journal.entries.at(-1)?.idx).toBe(29);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: published29Folder,
		});
		await client`insert into platform.platform_user_disables (user_id, disabled_at)
			values ('gap-disabled', '2026-09-30T01:00:00Z')`;
		await seedConversation();
	});

	afterEach(async () => {
		await client?.end();
		if (folder) await rm(folder, { recursive: true, force: true });
		if (published29Folder)
			await rm(published29Folder, { recursive: true, force: true });
	});

	it("executes published original25/27 below actual29 once and preserves all existing records", async () => {
		const before = await history();
		const data = await records();
		await publish([25, 27]);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: folder,
		});
		const after = await history();
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after.slice(before.length)).toEqual(
			retained.sourceTail
				.filter((row) => [25, 27].includes(row.idx))
				.map((row) =>
					expect.objectContaining({
						hash: row.sqlSHA256,
						created_at: String(row.when),
					}),
				),
		);
		expect(
			await client`select to_regclass('platform.relay_key_versions') as relation`,
		).toEqual([{ relation: "platform.relay_key_versions" }]);
		expect(
			await client`select column_name from information_schema.columns
			where table_schema='platform' and table_name='platform_api_credentials'
				and column_name='recipient_user_id'`,
		).toHaveLength(1);
		expect(await records()).toEqual(data);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: folder,
		});
		expect(await history()).toEqual(after);
		expect(await records()).toEqual(data);
	});

	it("serializes two migration runners on the same database", async () => {
		await publish([25, 27]);
		const before = await history();
		const data = await records();
		await Promise.all([
			builtStore.migratePlatformDatabase({
				databaseUrl,
				migrationsFolder: folder,
			}),
			builtStore.migratePlatformDatabase({
				databaseUrl,
				migrationsFolder: folder,
			}),
		]);
		expect(await history()).toHaveLength(before.length + 2);
		expect(await records()).toEqual(data);
	});

	it("recognizes previously executed historical identities without publishing absent SQL", async () => {
		const before = await history();
		const data = await records();
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: published29Folder,
		});
		expect(await history()).toEqual(before);
		expect(await records()).toEqual(data);
		expect(
			await client`select to_regclass('platform.relay_key_versions') as relation`,
		).toEqual([{ relation: null }]);
		await publish([25, 27]);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: folder,
		});
		const applied = await history();
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: published29Folder,
		});
		expect(await history()).toEqual(applied);
		expect(await records()).toEqual(data);
	});

	it.each(["unknown", "changed", "duplicate", "early_hole"] as const)(
		"rejects %s history before any missing DDL runs",
		async (fault) => {
			await publish([25]);
			if (fault === "unknown") {
				await client`insert into platform_migrations.history (hash, created_at)
					values (${"f".repeat(64)}, 1790792430788)`;
			} else if (fault === "changed") {
				await client`update platform_migrations.history set hash=${"f".repeat(64)}
					where created_at=${migrations[24]?.folderMillis ?? 0}`;
			} else if (fault === "duplicate") {
				await client`insert into platform_migrations.history (hash, created_at)
					select hash, created_at from platform_migrations.history order by id desc limit 1`;
			} else {
				await client`delete from platform_migrations.history
					where created_at=${migrations[20]?.folderMillis ?? 0}`;
			}
			const before = await history();
			const catalog = await readPlatformCatalog(client);
			const data = await records();
			await expect(
				builtStore.migratePlatformDatabase({
					databaseUrl,
					migrationsFolder: folder,
				}),
			).rejects.toThrow("Platform migration failed");
			expect(await history()).toEqual(before);
			expect(await readPlatformCatalog(client)).toEqual(catalog);
			expect(await records()).toEqual(data);
		},
	);

	it.each(["hash", "when"] as const)(
		"rejects changed historical source %s",
		async (fault) => {
			await publish([25]);
			if (fault === "hash") {
				await writeFile(
					resolve(folder, "0025_credential_delivery_approval.sql"),
					"select 'private-migration-sentinel';",
				);
			} else {
				const entry = journal.entries.find((row) => row.idx === 25);
				if (!entry) throw new Error("Missing controlled source");
				entry.when = 1790792430788;
				await writeFile(
					resolve(folder, "meta/_journal.json"),
					JSON.stringify(journal),
				);
			}
			const before = await history();
			const catalog = await readPlatformCatalog(client);
			const data = await records();
			await expect(
				builtStore.migratePlatformDatabase({
					databaseUrl,
					migrationsFolder: folder,
				}),
			).rejects.toThrow("Platform migration failed");
			expect(await history()).toEqual(before);
			expect(await readPlatformCatalog(client)).toEqual(catalog);
			expect(await records()).toEqual(data);
		},
	);

	it("rolls back all missing DDL when original26 conflicts with actual29", async () => {
		await publish([25, 26]);
		const before = await history();
		const catalog = await readPlatformCatalog(client);
		const data = await records();
		await expect(
			builtStore.migratePlatformDatabase({
				databaseUrl,
				migrationsFolder: folder,
			}),
		).rejects.toThrow("Platform migration failed");
		expect(await history()).toEqual(before);
		expect(await readPlatformCatalog(client)).toEqual(catalog);
		expect(await records()).toEqual(data);
	});

	it.each(["sql", "history"] as const)(
		"rolls back a %s failure after earlier missing DDL",
		async (fault) => {
			await publish([25]);
			if (fault === "sql") {
				journal.entries.push({
					idx: 30,
					when: 1790792430788,
					tag: "0030_controlled_failure",
					version: "7",
					breakpoints: true,
				});
				await writeFile(
					resolve(folder, "0030_controlled_failure.sql"),
					"select 1 / 0;",
				);
				await writeFile(
					resolve(folder, "meta/_journal.json"),
					JSON.stringify(journal),
				);
			} else {
				await client.unsafe(`create function platform_migrations.reject_gap_history()
				returns trigger language plpgsql as $$ begin
				if NEW.created_at = 1790724094107 then
					raise exception 'private-migration-sentinel'; end if; return NEW; end $$;
				create trigger reject_gap_history before insert on platform_migrations.history
				for each row execute function platform_migrations.reject_gap_history()`);
			}
			const before = await history();
			const catalog = await readPlatformCatalog(client);
			const data = await records();
			await expect(
				builtStore.migratePlatformDatabase({
					databaseUrl,
					migrationsFolder: folder,
				}),
			).rejects.toThrow(/^Platform migration failed$/);
			expect(await history()).toEqual(before);
			expect(await readPlatformCatalog(client)).toEqual(catalog);
			expect(await records()).toEqual(data);
		},
	);

	it("upgrades an actually executed original Task28 source and preserves its history", async () => {
		await client`drop schema if exists platform_reclamation_read cascade`;
		await client`drop schema platform cascade`;
		await client`drop schema platform_migrations cascade`;
		journal.entries = journal.entries.filter((row) => row.idx < 29);
		await publish([25, 26, 27, 28]);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: folder,
		});
		await client`insert into platform.platform_user_disables (user_id, disabled_by)
			values ('gap-legacy-disabled', 'gap-legacy-admin')`;
		await seedConversation();
		const before = await history();
		const data = await records();
		expect(before).toHaveLength(29);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: published29Folder,
		});
		const after = await history();
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after).toHaveLength(30);
		expect(await records()).toEqual(data);
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: published29Folder,
		});
		expect(await history()).toEqual(after);
		expect(await records()).toEqual(data);
	});
});

describe("published Relay authority migration", () => {
	let client: PostgresClient;
	let folder: string;
	let journal: {
		entries: {
			idx: number;
			when: number;
			tag: string;
			version: string;
			breakpoints: boolean;
		}[];
	};
	const sourceFolder = resolve(
		import.meta.dirname,
		"../../../migrations/platform",
	);
	const compiledFolder = resolve(import.meta.dirname, "../dist/migrations");
	const relayWhen = 1790844089732;
	const history = () =>
		client`select id, hash, created_at from platform_migrations.history order by id`;

	async function writeJournal() {
		journal.entries.sort((a, b) => a.idx - b.idx);
		await writeFile(
			resolve(folder, "meta/_journal.json"),
			JSON.stringify(journal),
		);
	}

	// Original SQL is really executed by the production consumer. No manual
	// history or synthetic post-state DDL establishes a historical checkpoint.
	async function prepareHistory(kind: "current29" | "original27" | "task28") {
		journal.entries = journal.entries.filter((row) =>
			kind === "current29" ? row.idx <= 29 : row.idx <= 24,
		);
		if (kind !== "current29") {
			for (const source of retained.sourceTail.filter(
				(row) => row.idx <= (kind === "original27" ? 27 : 28),
			)) {
				const sql = await readFile(
					new URL(`../test/fixtures/${source.tag}.sql`, import.meta.url),
				);
				expect(createHash("sha256").update(sql).digest("hex")).toBe(
					source.sqlSHA256,
				);
				await writeFile(resolve(folder, `${source.tag}.sql`), sql);
				journal.entries.push({
					idx: source.idx,
					when: source.when,
					tag: source.tag,
					version: "7",
					breakpoints: true,
				});
			}
		}
		await writeJournal();
		await builtStore.migratePlatformDatabase({
			databaseUrl,
			migrationsFolder: folder,
		});
	}

	async function seedOriginalRecords(hasTask28: boolean) {
		await client`insert into platform.relay_key_subjects
			(purpose, subject_id, last_version, current_version, updated_at)
			values ('personal', 'relay-migration-user', 2, 2, '2026-09-30T00:00:00.123456Z')`;
		for (const version of [1, 2]) {
			const keyId = `relay-migration-key-${version}`;
			await client`insert into platform.relay_key_versions
				(purpose, subject_id, key_version, key_id, ciphertext, created_at)
				values ('personal', 'relay-migration-user', ${version}, ${keyId},
					${client.json({ purpose: "personal", subjectId: "relay-migration-user", keyVersion: version, keyId, encryptedPayload: `controlled-ciphertext-${version}` })},
					'2026-09-30T00:00:00.234567Z')`;
		}
		await client`insert into platform.conversations
			(id, agent_id, actor_id, channel_id, status, session_generation, authorization_revision)
			values ('relay-migration-conversation', 'relay-migration-agent', 'relay-migration-user', 'web', 'ready', 3, 'original-relay-revision')`;
		await client`insert into platform.conversation_executions
			(execution_id, conversation_id, agent_id, actor_id, channel_id,
				turn_id, status, session_generation, delivery_fence, authorization_revision, created_at)
			values ('relay-migration-execution', 'relay-migration-conversation', 'relay-migration-agent',
				'relay-migration-user', 'web', 'relay-migration-turn', 'completed', 3, 7,
				'original-relay-revision', '2026-09-30T00:00:00.345678Z')`;
		if (hasTask28) {
			await client`update platform.conversation_executions set
				execution_source = 'web', relay_key_purpose = 'personal',
				relay_key_subject_id = 'relay-migration-user', relay_key_id = 'relay-migration-key-1', relay_key_version = 1
				where execution_id = 'relay-migration-execution'`;
		}
	}

	async function records(includeExecutionDeltaFields = true) {
		const project = async (
			table: string,
			order: string,
			keys: readonly string[],
		) => {
			const rows = await client.unsafe(
				`select to_jsonb(t)::text as record from ${table} t order by ${order}`,
			);
			return rows.map(({ record }) => {
				const value = JSON.parse(record) as Record<string, unknown>;
				return JSON.stringify(
					Object.fromEntries(
						keys.filter((key) => key in value).map((key) => [key, value[key]]),
					),
				);
			});
		};
		return {
			subjects: await project(
				"platform.relay_key_subjects",
				"purpose, subject_id",
				[
					"purpose",
					"subject_id",
					"last_version",
					"current_version",
					"updated_at",
				],
			),
			versions: await project(
				"platform.relay_key_versions",
				"purpose, subject_id, key_version",
				[
					"purpose",
					"subject_id",
					"key_version",
					"key_id",
					"ciphertext",
					"created_at",
				],
			),
			conversations: await project("platform.conversations", "id", [
				"id",
				"agent_id",
				"actor_id",
				"channel_id",
				"status",
				"session_generation",
				"authorization_revision",
			]),
			executions: await project(
				"platform.conversation_executions",
				"execution_id",
				[
					"execution_id",
					"conversation_id",
					"agent_id",
					"actor_id",
					"channel_id",
					"turn_id",
					"status",
					"session_generation",
					"delivery_fence",
					"authorization_revision",
					"created_at",
					...(includeExecutionDeltaFields
						? [
								"execution_source",
								"relay_key_purpose",
								"relay_key_subject_id",
								"relay_key_id",
								"relay_key_version",
							]
						: []),
				],
			),
		};
	}

	function schemaDelta(
		before: Awaited<ReturnType<typeof relayCatalog>>,
		after: Awaited<ReturnType<typeof relayCatalog>>,
	) {
		const byKey = (
			rows: readonly Record<string, unknown>[],
			keys: readonly string[],
		) =>
			new Map(
				rows.map((row) => [
					keys.map((key) => String(row[key])).join(":"),
					JSON.stringify(row),
				]),
			);
		const changed = (
			rowsBefore: readonly Record<string, unknown>[],
			rowsAfter: readonly Record<string, unknown>[],
			keys: readonly string[],
		) => {
			const previous = byKey(rowsBefore, keys);
			return rowsAfter
				.filter(
					(row) =>
						previous.get(keys.map((key) => String(row[key])).join(":")) !==
						JSON.stringify(row),
				)
				.map((row) => keys.map((key) => String(row[key])).join(":"))
				.sort();
		};
		return {
			columns: changed(before.catalog.columns, after.catalog.columns, [
				"table_name",
				"column_name",
			]),
			checks: changed(before.catalog.checks, after.catalog.checks, [
				"table_name",
				"constraint_name",
			]),
			indexes: changed(before.catalog.indexes, after.catalog.indexes, [
				"tablename",
				"indexname",
			]),
			enums: changed(before.catalog.enums, after.catalog.enums, [
				"typname",
				"enumlabel",
			]),
		};
	}

	async function relayCatalog() {
		return {
			catalog: await readPlatformCatalog(client),
			relations: [
				...(await client`select oid, relname, relkind, relpersistence, relrowsecurity, relforcerowsecurity
				from pg_class where oid in (to_regclass('platform.relay_key_subjects'), to_regclass('platform.relay_key_versions')) order by relname`),
			],
			constraints: [
				...(await client`select t.relname, c.conname, c.convalidated, c.condeferrable, c.condeferred,
				pg_get_constraintdef(c.oid, true) as definition
				from pg_constraint c join pg_class t on t.oid = c.conrelid
				where c.conrelid in (to_regclass('platform.relay_key_subjects'), to_regclass('platform.relay_key_versions'))
					or c.confrelid in (to_regclass('platform.relay_key_subjects'), to_regclass('platform.relay_key_versions'))
				order by t.relname, c.conname`),
			],
		};
	}

	beforeEach(async () => {
		client = postgres(databaseUrl, { max: 1 });
		await client`drop schema if exists platform_reclamation_read cascade`;
		await client`drop schema if exists platform cascade`;
		await client`drop schema if exists platform_migrations cascade`;
		folder = await mkdtemp(resolve(tmpdir(), "agent-infra-relay-migration-"));
		await cp(sourceFolder, folder, { recursive: true });
		journal = JSON.parse(
			await readFile(resolve(folder, "meta/_journal.json"), "utf8"),
		);
	});

	afterEach(async () => {
		await client?.end();
		if (folder) await rm(folder, { recursive: true, force: true });
	});

	// Compare the published SQL and snapshots before exercising both migration entry points.
	it("publishes the same new authority and immutable history in source and compiled artifacts", async () => {
		expect(journal.entries.map((row) => row.idx)).toEqual([
			...Array.from({ length: 25 }, (_, idx) => idx),
			29,
			30,
			31,
			32,
			33,
			34,
			35,
			36,
			37,
			38,
			39,
			40,
			41,
			42,
			43,
			44,
			45,
			46,
			47,
			48,
			49,
			50,
			51,
			52,
			53,
			54,
			55,
			56,
			57,
			58,
			59,
			60,
			61,
			62,
			63,
			64,
			65,
			66,
			67,
			68,
			69,
			70,
			71,
			72,
			73,
			74,
			75,
			76,
			77,
			78,
			79,
			80,
			81,
			82,
			83,
			84,
			85,
			86,
			87,
			88,
			89,
			90,
			91,
			92,
			93,
			94,
			95,
			96,
			97,
			98,
			99,
			100,
			101,
			102,
			103,
			104,
			105,
			106,
			107,
			108,
			109,
			110,
			111,
			112,
			113,
			114,
			115,
			116,
			117,
			118,
			119,
			120,
			121,
			122,
			123,
			124,
			125,
			126,
			127,
			128,
		]);
		expect(journal.entries.find((entry) => entry.idx === 45)).toMatchObject({
			idx: 45,
			tag: "0045_skill_hub_organization_scope",
		});
		expect(journal.entries.find((entry) => entry.idx === 46)).toMatchObject({
			idx: 46,
			tag: "0046_commit_wakeups",
		});
		expect(journal.entries.find((entry) => entry.idx === 47)).toMatchObject({
			idx: 47,
			tag: "0047_skill_agent_binding_revision",
		});
		expect(journal.entries.find((entry) => entry.idx === 48)).toMatchObject({
			idx: 48,
			tag: "0048_skill_agent_binding_history",
		});
		expect(journal.entries.find((entry) => entry.idx === 49)).toMatchObject({
			idx: 49,
			tag: "0049_connection_installation_authorization",
		});
		expect(journal.entries.find((entry) => entry.idx === 50)).toMatchObject({
			idx: 50,
			tag: "0050_connection_installation_attempts",
		});
		expect(journal.entries.find((entry) => entry.idx === 51)).toMatchObject({
			idx: 51,
			tag: "0051_connection_installation_attempt_expiry",
		});
		expect(journal.entries.find((entry) => entry.idx === 52)).toMatchObject({
			idx: 52,
			tag: "0052_stop_confirmation_deadline",
		});
		expect(journal.entries.find((entry) => entry.idx === 53)).toMatchObject({
			idx: 53,
			tag: "0053_conversation_audit_execution_index",
		});
		expect(journal.entries.find((entry) => entry.idx === 54)).toMatchObject({
			idx: 54,
			tag: "0054_skill_agent_binding_applied_receipt",
		});
		expect(journal.entries.find((entry) => entry.idx === 55)).toMatchObject({
			idx: 55,
			tag: "0055_platform_execution_failure_events",
		});
		expect(journal.entries.find((entry) => entry.idx === 56)).toMatchObject({
			idx: 56,
			tag: "0056_wecom_connection_authorization",
		});
		expect(journal.entries.find((entry) => entry.idx === 57)).toMatchObject({
			idx: 57,
			tag: "0057_trace_context",
		});
		expect(journal.entries.find((entry) => entry.idx === 58)).toMatchObject({
			idx: 58,
			tag: "0058_accepted_original_host",
		});
		expect(journal.entries.find((entry) => entry.idx === 59)).toMatchObject({
			idx: 59,
			tag: "0059_skill_project_content",
		});
		expect(journal.entries.find((entry) => entry.idx === 61)).toMatchObject({
			idx: 61,
			tag: "0061_wecom_conversation_rotation",
		});
		expect(journal.entries.find((entry) => entry.idx === 62)).toMatchObject({
			idx: 62,
			tag: "0062_wecom_inbound_media",
		});
		expect(journal.entries.find((entry) => entry.idx === 63)).toMatchObject({
			idx: 63,
			tag: "0063_wecom_outbound_media",
		});
		expect(journal.entries.find((entry) => entry.idx === 77)).toMatchObject({
			idx: 77,
			tag: "0077_snapshot_upload_admission",
		});
		expect(journal.entries.find((entry) => entry.idx === 81)).toMatchObject({
			idx: 81,
			tag: "0081_connection_manual_associations",
		});
		expect(journal.entries.find((entry) => entry.idx === 82)).toMatchObject({
			idx: 82,
			tag: "0082_operations_resource_snapshots",
		});
		expect(journal.entries.find((entry) => entry.idx === 85)).toMatchObject({
			idx: 85,
			tag: "0085_conversation_event_terminal_cursor",
		});
		expect(journal.entries.find((entry) => entry.idx === 86)).toMatchObject({
			idx: 86,
			tag: "0086_workload_certificate_reconciliation",
		});
		expect(journal.entries.find((entry) => entry.idx === 87)).toMatchObject({
			idx: 87,
			tag: "0087_operations_request_inventory",
		});
		expect(journal.entries.find((entry) => entry.idx === 88)).toMatchObject({
			idx: 88,
			tag: "0088_session_workspace_reclamation_read",
		});
		expect(journal.entries.find((entry) => entry.idx === 89)).toMatchObject({
			idx: 89,
			tag: "0089_operations_outbox_scope",
		});
		expect(journal.entries.find((entry) => entry.idx === 90)).toMatchObject({
			idx: 90,
			tag: "0090_executor_stop_drain",
		});
		expect(journal.entries.find((entry) => entry.idx === 91)).toMatchObject({
			idx: 91,
			tag: "0091_connection_host_supplies",
		});
		expect(journal.entries.find((entry) => entry.idx === 92)).toMatchObject({
			idx: 92,
			tag: "0092_executor_reserve_startup",
		});
		expect(journal.entries.find((entry) => entry.idx === 93)).toMatchObject({
			idx: 93,
			tag: "0093_connection_manual_descriptor",
		});
		expect(journal.entries.find((entry) => entry.idx === 94)).toMatchObject({
			idx: 94,
			tag: "0094_connection_manual_confirm",
		});
		expect(journal.entries.find((entry) => entry.idx === 95)).toMatchObject({
			idx: 95,
			tag: "0095_connection_manual_permit",
		});
		expect(journal.entries.find((entry) => entry.idx === 96)).toMatchObject({
			idx: 96,
			tag: "0096_connection_principal_pin_rules",
		});
		expect(journal.entries.find((entry) => entry.idx === 97)).toMatchObject({
			idx: 97,
			tag: "0097_runtime_safety_evidence",
		});
		expect(journal.entries.find((entry) => entry.idx === 98)).toMatchObject({
			idx: 98,
			tag: "0098_oidc_employee_accounts",
		});
		expect(journal.entries.find((entry) => entry.idx === 99)).toMatchObject({
			idx: 99,
			tag: "0099_oidc_logout_receipts",
		});
		expect(journal.entries.find((entry) => entry.idx === 100)).toMatchObject({
			idx: 100,
			tag: "0100_template_auto_publications",
		});
		expect(journal.entries.find((entry) => entry.idx === 101)).toMatchObject({
			idx: 101,
			tag: "0101_external_services",
		});
		expect(journal.entries.find((entry) => entry.idx === 102)).toMatchObject({
			idx: 102,
			tag: "0102_wecom_busy_modes",
		});
		expect(journal.entries.find((entry) => entry.idx === 103)).toMatchObject({
			idx: 103,
			tag: "0103_personal_runtime_bindings",
		});
		expect(journal.entries.find((entry) => entry.idx === 104)).toMatchObject({
			idx: 104,
			tag: "0104_agent_maintenance_directory",
		});
		expect(journal.entries.find((entry) => entry.idx === 105)).toMatchObject({
			idx: 105,
			tag: "0105_scoped_template_publication_source",
		});
		expect(journal.entries.find((entry) => entry.idx === 106)).toMatchObject({
			idx: 106,
			tag: "0106_personal_runtime_dispatch",
		});
		expect(journal.entries.find((entry) => entry.idx === 107)).toMatchObject({
			idx: 107,
			tag: "0107_runtime_target_registrations",
		});
		expect(journal.entries.find((entry) => entry.idx === 108)).toMatchObject({
			idx: 108,
			tag: "0108_connection_historical_revocation",
		});
		expect(journal.entries.find((entry) => entry.idx === 109)).toMatchObject({
			idx: 109,
			tag: "0109_personal_api_relay_key",
		});
		expect(journal.entries.find((entry) => entry.idx === 110)).toMatchObject({
			idx: 110,
			tag: "0110_personal_relay_selection",
		});
		expect(journal.entries.find((entry) => entry.idx === 111)).toMatchObject({
			idx: 111,
			tag: "0111_wecom_conversation_predecessor",
		});
		expect(journal.entries.find((entry) => entry.idx === 112)).toMatchObject({
			idx: 112,
			tag: "0112_wecom_batch_input",
		});
		expect(journal.entries.find((entry) => entry.idx === 113)).toMatchObject({
			idx: 113,
			tag: "0113_wecom_final_route",
		});
		expect(journal.entries.find((entry) => entry.idx === 114)).toMatchObject({
			idx: 114,
			tag: "0114_personal_runtime_continuation",
		});
		expect(journal.entries.find((entry) => entry.idx === 115)).toMatchObject({
			idx: 115,
			tag: "0115_agent_relay_selection",
		});
		expect(journal.entries.find((entry) => entry.idx === 116)).toMatchObject({
			idx: 116,
			tag: "0116_web_conversation_title",
		});
		expect(journal.entries.find((entry) => entry.idx === 117)).toMatchObject({
			idx: 117,
			tag: "0117_workspace_checkpoints",
		});
		expect(journal.entries.find((entry) => entry.idx === 118)).toMatchObject({
			idx: 118,
			tag: "0118_connection_historical_revocation_trust",
		});
		expect(journal.entries.find((entry) => entry.idx === 119)).toMatchObject({
			idx: 119,
			tag: "0119_wecom_control_notices",
		});
		expect(journal.entries.find((entry) => entry.idx === 120)).toMatchObject({
			idx: 120,
			tag: "0120_wecom_native_stream_window",
		});
		expect(journal.entries.find((entry) => entry.idx === 121)).toMatchObject({
			idx: 121,
			tag: "0121_session_workspace_retention_read",
		});
		expect(journal.entries.find((entry) => entry.idx === 122)).toMatchObject({
			idx: 122,
			tag: "0122_connection_same_principal_reauthorization",
		});
		expect(journal.entries.find((entry) => entry.idx === 123)).toMatchObject({
			idx: 123,
			tag: "0123_session_recovery_writer_observations",
		});
		expect(journal.entries.find((entry) => entry.idx === 124)).toMatchObject({
			idx: 124,
			tag: "0124_ordinary_worker_readback",
		});
		expect(journal.entries.find((entry) => entry.idx === 125)).toMatchObject({
			idx: 125,
			tag: "0125_template_publication_deployment",
		});
		expect(journal.entries.find((entry) => entry.idx === 126)).toMatchObject({
			idx: 126,
			tag: "0126_workload_attempted_deployment_binding",
		});
		expect(journal.entries.find((entry) => entry.idx === 127)).toMatchObject({
			idx: 127,
			tag: "0127_worker_network_mount",
		});
		expect(journal.entries.at(-1)).toMatchObject({
			idx: 128,
			tag: "0128_skill_execution_evidence",
		});
		const sourceJournal = await readFile(
			resolve(sourceFolder, "meta/_journal.json"),
		);
		expect(
			await readFile(resolve(compiledFolder, "meta/_journal.json")),
		).toEqual(sourceJournal);
		for (const entry of journal.entries) {
			expect(
				await readFile(resolve(compiledFolder, `${entry.tag}.sql`)),
			).toEqual(await readFile(resolve(sourceFolder, `${entry.tag}.sql`)));
		}
		for (const name of [
			"0030_snapshot.json",
			"0116_snapshot.json",
			"0117_snapshot.json",
			"0118_snapshot.json",
			"0119_snapshot.json",
			"0120_snapshot.json",
			"0121_snapshot.json",
			"0122_snapshot.json",
			"0123_snapshot.json",
			"0124_snapshot.json",
			"0125_snapshot.json",
			"0126_snapshot.json",
			"0127_snapshot.json",
			"0128_snapshot.json",
		]) {
			expect(await readFile(resolve(compiledFolder, "meta", name))).toEqual(
				await readFile(resolve(sourceFolder, "meta", name)),
			);
		}
		await migratePlatformDatabase({ databaseUrl });
		const before = await history();
		const catalog = await relayCatalog();
		await builtStore.migratePlatformDatabase({ databaseUrl });
		expect(await history()).toEqual(before);
		expect(await relayCatalog()).toEqual(catalog);
		expect(catalog.relations.map((row) => row.relname)).toEqual([
			"relay_key_subjects",
			"relay_key_versions",
		]);
		expect(before).toHaveLength(migrations.length);
	}, 30_000);

	it("upgrades actual29 without Relay, then repeats with no history or catalog drift", async () => {
		await prepareHistory("current29");
		const before = await history();
		expect(
			await client`select to_regclass('platform.relay_key_versions') as relation`,
		).toEqual([{ relation: null }]);
		await builtStore.migratePlatformDatabase({ databaseUrl });
		const after = await history();
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after.slice(before.length)).toEqual(
			migrations
				.filter((migration) => migration.folderMillis >= relayWhen)
				.map((migration) =>
					expect.objectContaining({
						created_at: String(migration.folderMillis),
						hash: migration.hash,
					}),
				),
		);
		const catalog = await relayCatalog();
		await seedOriginalRecords(false);
		const data = await records();
		await builtStore.migratePlatformDatabase({ databaseUrl });
		expect(await history()).toEqual(after);
		expect(await relayCatalog()).toEqual(catalog);
		expect(await records()).toEqual(data);
	}, 15_000);

	it.each(["original27", "task28"] as const)(
		"keeps actually executed %s SQL/history, ciphertext, current pointer and original Execution reference",
		async (kind) => {
			await prepareHistory(kind);
			const originalHistory = await history();
			expect(originalHistory).toHaveLength(kind === "original27" ? 28 : 29);
			await seedOriginalRecords(kind === "task28");
			const data = await records(kind !== "original27");
			// First consume only the already-published29 compatibility migration.
			journal = JSON.parse(
				await readFile(resolve(sourceFolder, "meta/_journal.json"), "utf8"),
			);
			journal.entries = journal.entries.filter((row) => row.idx <= 29);
			await writeJournal();
			await builtStore.migratePlatformDatabase({
				databaseUrl,
				migrationsFolder: folder,
			});
			const before = await history();
			expect(before.slice(0, originalHistory.length)).toEqual(originalHistory);
			expect(await records(kind !== "original27")).toEqual(data);
			const catalog = await relayCatalog();
			await builtStore.migratePlatformDatabase({ databaseUrl });
			const after = await history();
			expect(after.slice(0, before.length)).toEqual(before);
			expect(after).toHaveLength(
				before.length +
					migrations.filter((migration) => migration.folderMillis >= relayWhen)
						.length,
			);
			expect(after.slice(before.length)).toEqual(
				migrations
					.filter((migration) => migration.folderMillis >= relayWhen)
					.map((migration) =>
						expect.objectContaining({
							created_at: String(migration.folderMillis),
							hash: migration.hash,
						}),
					),
			);
			const afterCatalog = await relayCatalog();
			const skillHubColumns = [
				"skill_hub_agent_bindings:agent_id",
				"skill_hub_agent_bindings:agent_version",
				"skill_hub_agent_bindings:applied_receipt",
				"skill_hub_agent_bindings:created_at",
				"skill_hub_agent_bindings:failure_reason",
				"skill_hub_agent_bindings:grant",
				"skill_hub_agent_bindings:skill_version_id",
				"skill_hub_agent_bindings:state",
				"skill_hub_agent_bindings:sync_revision",
				"skill_hub_agent_bindings:updated_at",
				"skill_hub_agent_bindings:configuration_revision",
				"skill_hub_installations:id",
				"skill_hub_installations:installed_at",
				"skill_hub_installations:need_upgrade",
				"skill_hub_installations:principal_id",
				"skill_hub_installations:principal_type",
				"skill_hub_installations:skill_version_id",
				"skill_hub_installations:state",
				"skill_hub_installations:updated_at",
				// 0059：网页编辑的 Skill 项目内容（#2906）。
				"skill_hub_project_contents:content_digest",
				"skill_hub_project_contents:file_count",
				"skill_hub_project_contents:files",
				"skill_hub_project_contents:owner_id",
				"skill_hub_project_contents:project_id",
				"skill_hub_project_contents:revision",
				"skill_hub_project_contents:total_bytes",
				"skill_hub_project_contents:updated_at",
				"skill_hub_skills:created_at",
				"skill_hub_skills:id",
				"skill_hub_skills:name",
				"skill_hub_skills:owner_id",
				"skill_hub_skills:status",
				"skill_hub_skills:updated_at",
				"skill_hub_skills:organization_id",
				"skill_hub_versions:created_at",
				"skill_hub_versions:id",
				"skill_hub_versions:manifest_digest",
				"skill_hub_versions:need_upgrade",
				"skill_hub_versions:owner_id",
				"skill_hub_versions:package_digest",
				"skill_hub_versions:package_object_version",
				"skill_hub_versions:provider",
				"skill_hub_versions:review_reason",
				"skill_hub_versions:reviewed_by",
				"skill_hub_versions:revoked_at",
				"skill_hub_versions:signature_digest",
				"skill_hub_versions:skill_id",
				"skill_hub_versions:state",
				"skill_hub_versions:version",
				"skill_hub_versions:visibility",
			];
			const skillHubChecks = [
				"skill_hub_agent_bindings:skill_hub_agent_binding_configuration_revision_safe",
				"skill_hub_agent_bindings:skill_hub_agent_binding_failure_binding",
				"skill_hub_agent_bindings:skill_hub_agent_binding_receipt_binding",
				"skill_hub_agent_bindings:skill_hub_agent_binding_state_valid",
				"skill_hub_agent_bindings:skill_hub_agent_binding_sync_revision_safe",
				"skill_hub_agent_bindings:skill_hub_agent_binding_version_non_empty",
				"skill_hub_installations:skill_hub_installation_id_non_empty",
				"skill_hub_installations:skill_hub_installation_principal_non_empty",
				"skill_hub_installations:skill_hub_installation_principal_type_valid",
				"skill_hub_installations:skill_hub_installation_state_valid",
				"skill_hub_project_contents:skill_hub_project_content_digest_hex",
				"skill_hub_project_contents:skill_hub_project_content_file_count_bounded",
				"skill_hub_project_contents:skill_hub_project_content_files_array",
				"skill_hub_project_contents:skill_hub_project_content_revision_positive",
				"skill_hub_project_contents:skill_hub_project_content_total_bytes_bounded",
				"skill_hub_skills:skill_hub_skill_id_non_empty",
				"skill_hub_skills:skill_hub_skill_name_non_empty",
				"skill_hub_skills:skill_hub_skill_organization_non_empty",
				"skill_hub_skills:skill_hub_skill_owner_non_empty",
				"skill_hub_skills:skill_hub_skill_status_valid",
				"skill_hub_versions:skill_hub_version_id_non_empty",
				"skill_hub_versions:skill_hub_version_manifest_digest_hex",
				"skill_hub_versions:skill_hub_version_object_version_non_empty",
				"skill_hub_versions:skill_hub_version_owner_non_empty",
				"skill_hub_versions:skill_hub_version_package_digest_hex",
				"skill_hub_versions:skill_hub_version_provider_valid",
				"skill_hub_versions:skill_hub_version_review_binding",
				"skill_hub_versions:skill_hub_version_signature_digest_hex",
				"skill_hub_versions:skill_hub_version_state_valid",
				"skill_hub_versions:skill_hub_version_visibility_valid",
			];
			const skillHubIndexes = [
				"skill_hub_agent_bindings:skill_hub_agent_binding_agent_idx",
				"skill_hub_agent_bindings:skill_hub_agent_binding_pk",
				"skill_hub_installations:skill_hub_installation_principal_idx",
				"skill_hub_installations:skill_hub_installation_principal_version_unique",
				"skill_hub_installations:skill_hub_installations_pkey",
				"skill_hub_project_contents:skill_hub_project_contents_pkey",
				"skill_hub_skills:skill_hub_skill_id_owner_unique",
				"skill_hub_skills:skill_hub_skill_owner_idx",
				"skill_hub_skills:skill_hub_skill_owner_name_unique",
				"skill_hub_skills:skill_hub_skills_pkey",
				"skill_hub_versions:skill_hub_version_skill_version_unique",
				"skill_hub_versions:skill_hub_version_state_idx",
				"skill_hub_versions:skill_hub_versions_pkey",
			];
			const expectedDelta = {
				columns: [
					...(kind === "original27"
						? [
								"browser_sessions:principal",
								"conversation_executions:execution_source",
								"conversation_executions:original_operation_digest",
								"conversation_executions:original_submit_host_session_ref",
								"conversation_executions:principal_type",
								"conversation_executions:relay_key_id",
								"conversation_executions:relay_key_purpose",
								"conversation_executions:relay_key_subject_id",
								"conversation_executions:relay_key_version",
								"conversation_executions:runtime_submit_protocol",
								"conversation_executions:sandbox_id",
								"conversation_executions:task_wait_deadline",
								"conversation_executions:task_wait_order",
								"conversation_stops:confirmation_deadline",
								"conversation_stops:confirmation_timed_out_at",
								"conversations:principal_type",
							]
						: [
								"browser_sessions:principal",
								"conversation_executions:principal_type",
								"conversation_executions:sandbox_id",
								"conversations:principal_type",
							]),
					"browser_sessions:absolute_expires_at",
					"agent_applications:creation_channel",
					"agent_applications:creator_principal_id",
					"agent_applications:creator_principal_type",
					...skillHubColumns,
					"wecom_receipts:connection_authorization_fact",
					"outbox_items:trace_parent",
					"conversation_executions:accepted_original_host_session_ref",
					"conversation_executions:unknown_since",
					"conversation_executions:terminal_observed_at",
					// #3377：长连接流式进度的帧序号。
					"wecom_receipts:stream_frame_seq",
					// #3078：Runtime 修订（ADR-0028）。
					"agent_configuration_revisions:runtime_revision",
				],
				checks: [
					...(kind === "original27"
						? [
								"conversation_events:conversation_event_source_binding",
								"conversation_executions:conversation_execution_key_binding",
								"conversation_executions:conversation_execution_original_digest_binding",
								"conversation_executions:conversation_execution_principal_type_valid",
								"conversation_executions:conversation_execution_task_wait_binding",
								"conversation_generation_tombstones:conversation_generation_tombstone_principal_valid",
								"conversations:conversation_principal_type_valid",
							]
						: [
								// 0042 admits the Platform's own cancellation event.
								"conversation_events:conversation_event_source_binding",
								"conversation_executions:conversation_execution_key_binding",
								"conversation_executions:conversation_execution_original_digest_binding",
								"conversation_executions:conversation_execution_principal_type_valid",
								"conversation_executions:conversation_execution_task_wait_binding",
								"conversation_generation_tombstones:conversation_generation_tombstone_principal_valid",
								"conversations:conversation_principal_type_valid",
							]),
					...skillHubChecks,
					"outbox_items:outbox_trace_parent_w3c",
				],
				indexes: [
					...(kind === "original27"
						? [
								"conversation_executions:conversation_execution_agent_wait_idx",
								"conversation_executions:conversation_execution_task_wait_order_unique",
								"conversations:conversation_principal_binding_unique",
							]
						: ["conversations:conversation_principal_binding_unique"]),
					"browser_sessions:browser_sessions_absolute_expires_at",
					...skillHubIndexes,
					"conversation_audit_events:conversation_audit_execution_idx",
				],
				enums:
					kind === "original27"
						? ["conversation_execution_status:waiting"]
						: [],
			};

			expectedDelta.checks.push(
				"agent_configuration_revisions:agent_configuration_identity_matches",
				"agent_configuration_revisions:agent_configuration_runtime_revision_range",
				"conversation_executions:conversation_execution_accepted_original_host",
			);
			expectedDelta.checks.push(
				"agent_applications:agent_application_creation_provenance",
				"agent_applications:agent_application_management_state_valid",
			);
			expectedDelta.columns.push(
				...[
					"namespace",
					"revision",
					"configuration",
					"reserve_sizing",
					"updated_at",
				].map((name) => `session_sandbox_budgets:${name}`),
				...[
					"sandbox_id",
					"session_id",
					"agent_id",
					"namespace",
					"profile_digest",
					"profile",
					"status",
					"operations",
					"lease_owner",
					"lease_expires_at",
					"delivery_fence",
					"expires_at",
					"created_at",
					"updated_at",
					"ready_at",
					"claimed_at",
					"retired_at",
				].map((name) => `session_sandbox_reserves:${name}`),
				...[
					"sandbox_id",
					"namespace",
					"resources",
					"compute_released",
					"released",
				].map((name) => `session_sandbox_resource_charges:${name}`),
			);
			expectedDelta.checks.push(
				...["fence_safe", "id_uuid", "status_valid"].map(
					(name) => `session_sandbox_reserves:session_sandbox_reserve_${name}`,
				),
			);
			expectedDelta.indexes.push(
				"session_sandbox_budgets:session_sandbox_budgets_pkey",
				"session_sandbox_reserves:session_sandbox_reserve_session_unique",
				"session_sandbox_reserves:session_sandbox_reserves_pkey",
				"session_sandbox_resource_charges:session_sandbox_resource_charges_pkey",
			);
			expectedDelta.checks.push(
				...["owner_type", "state", "request_digest"].map(
					(name) =>
						`workspace_snapshot_upload_objects:snapshot_upload_object_${name}`,
				),
				...["owner_type", "id", "policy_hash", "bytes", "times"].map(
					(name) =>
						`workspace_snapshot_upload_admissions:snapshot_upload_admission_${name}`,
				),
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservation_bytes_positive",
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservation_digest_format",
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservation_owner_type",
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservation_status",
				"workspace_snapshot_bindings:workspace_snapshot_binding_digest_format",
				"workspace_snapshot_bindings:workspace_snapshot_binding_name",
				"workspace_snapshots:workspace_snapshot_digest_format",
				"workspace_snapshots:workspace_snapshot_owner_type",
				"workspace_snapshots:workspace_snapshot_sizes_positive",
				"workspace_snapshots:workspace_snapshot_status",
			);
			expectedDelta.columns.push(
				...[
					"object_ref",
					"reservation_id",
					"owner_type",
					"owner_id",
					"idempotency_key",
					"request_digest",
					"expires_at",
					"state",
					"object_version",
					"fence_version",
					"scan_cursor",
					"created_at",
					"updated_at",
				].map((name) => `workspace_snapshot_upload_objects:${name}`),
				...[
					"id",
					"owner_type",
					"owner_id",
					"policy_hash",
					"reserved_bytes",
					"created_at",
					"expires_at",
					"retain_until",
					"released_at",
				].map((name) => `workspace_snapshot_upload_admissions:${name}`),
				...[
					"id",
					"owner_type",
					"owner_id",
					"idempotency_key",
					"request_digest",
					"reserved_bytes",
					"status",
					"expires_at",
					"created_at",
					"updated_at",
					"released_at",
					"snapshot_id",
					"object_ref",
					"object_version",
				].map((name) => `workspace_snapshot_upload_reservations:${name}`),
				...[
					"agent_id",
					"configuration_revision",
					"created_at",
					"digest",
					"name",
					"size_bytes",
					"snapshot_id",
				].map((name) => `workspace_snapshot_bindings:${name}`),
				...[
					"created_at",
					"deleted_at",
					"digest",
					"file_count",
					"id",
					"media_type",
					"object_ref",
					"object_version",
					"owner_id",
					"owner_type",
					"size_bytes",
					"source",
					"status",
					"unpacked_size_bytes",
				].map((name) => `workspace_snapshots:${name}`),
			);
			expectedDelta.indexes.push(
				"workspace_snapshot_upload_objects:workspace_snapshot_upload_objects_pkey",
				"workspace_snapshot_upload_objects:snapshot_upload_object_recovery_idx",
				"workspace_snapshot_upload_objects:snapshot_upload_object_reservation_idx",
				"workspace_snapshot_upload_admissions:workspace_snapshot_upload_admissions_pkey",
				"workspace_snapshot_upload_admissions:snapshot_upload_admission_retention_idx",
				"workspace_snapshot_upload_admissions:snapshot_upload_admission_owner_created_idx",
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservation_key_unique",
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservation_owner_status_idx",
				"workspace_snapshot_upload_reservations:workspace_snapshot_upload_reservations_pkey",
				"workspace_snapshot_bindings:workspace_snapshot_agent_name_revision_unique",
				"workspace_snapshot_bindings:workspace_snapshot_binding_agent_idx",
				"workspace_snapshot_bindings:workspace_snapshot_bindings_snapshot_id_agent_id_configuration_",
				"workspace_snapshots:workspace_snapshot_owner_id_unique",
				"workspace_snapshots:workspace_snapshot_owner_idx",
				"workspace_snapshots:workspace_snapshots_pkey",
			);
			expectedDelta.columns.push(
				...[
					"agent_id",
					"association_revision",
					"consumer_id",
					"consumer_revision",
					"created_at",
					"failure_code",
					"idempotency_key",
					"operation_id",
					"receipt",
					"registered_at",
					"request",
					"request_digest",
					"sending_at",
					"source_key",
					"source_namespace",
					"status",
					"updated_at",
				].map((name) => `connection_consumer_registrations:${name}`),
			);
			expectedDelta.checks.push(
				...[
					"digest",
					"failure",
					"receipt",
					"request",
					"revision",
					"source",
					"status",
				].map(
					(name) =>
						`connection_consumer_registrations:connection_consumer_registration_${name}`,
				),
			);
			expectedDelta.indexes.push(
				"connection_consumer_registrations:connection_consumer_registration_agent_unique",
				"connection_consumer_registrations:connection_consumer_registration_consumer_unique",
				"connection_consumer_registrations:connection_consumer_registration_source_unique",
				"connection_consumer_registrations:connection_consumer_registration_status_idx",
				"connection_consumer_registrations:connection_consumer_registrations_pkey",
			);
			expectedDelta.columns.push(
				...[
					"agent_id",
					"created_at",
					"disabled_at",
					"failure_code",
					"idempotency_key",
					"operation_id",
					"receipt",
					"registration_operation_id",
					"request",
					"request_digest",
					"result_revision",
					"sending_at",
					"source_namespace",
					"status",
					"updated_at",
				].map((name) => `connection_consumer_disables:${name}`),
			);
			expectedDelta.checks.push(
				...["failure", "identity", "receipt", "request", "status"].map(
					(name) =>
						`connection_consumer_disables:connection_consumer_disable_${name}`,
				),
			);
			expectedDelta.indexes.push(
				"connection_consumer_disables:connection_consumer_disable_agent_unique",
				"connection_consumer_disables:connection_consumer_disable_registration_unique",
				"connection_consumer_disables:connection_consumer_disable_status_idx",
				"connection_consumer_disables:connection_consumer_disables_pkey",
			);
			expectedDelta.columns.push(
				...[
					"agent_id",
					"association_revision",
					"connection_agent_id",
					"created_at",
					"credential_ciphertext",
					"credential_fingerprint",
					"owner_id",
					"updated_at",
					"verified_at",
				].map((name) => `connection_manual_associations:${name}`),
			);
			expectedDelta.checks.push(
				...["ciphertext", "identity"].map(
					(name) =>
						`connection_manual_associations:connection_manual_association_${name}`,
				),
			);
			expectedDelta.indexes.push(
				"connection_manual_associations:connection_manual_association_agent_unique",
				"connection_manual_associations:connection_manual_association_credential_unique",
				"connection_manual_associations:connection_manual_association_dek_unique",
				"connection_manual_associations:connection_manual_associations_pkey",
			);
			expectedDelta.columns.push(
				...[
					"agent_id",
					"association_revision",
					"callback_url",
					"client_id",
					"created_at",
					"profile_fingerprint",
					"registration_key_hash",
					"source_ref",
					"source_revision",
					"updated_at",
				].map((name) => `connection_machine_client_bindings:${name}`),
			);
			expectedDelta.checks.push(
				"connection_machine_client_bindings:connection_machine_client_binding_identity",
			);
			expectedDelta.indexes.push(
				"connection_machine_client_bindings:connection_machine_client_binding_client_unique",
				"connection_machine_client_bindings:connection_machine_client_binding_registration_hash_unique",
				"connection_machine_client_bindings:connection_machine_client_bindings_pkey",
			);
			expectedDelta.columns.push(
				...[
					"approval_source_ref",
					"approval_source_revision",
					"attempt_id",
					"agent_id",
					"association_revision",
					"ref",
					"revision",
					"state",
					"system_fingerprint",
					"updated_at",
				].map((name) => `connection_host_supplies:${name}`),
			);
			expectedDelta.checks.push(
				"connection_host_supplies:connection_host_supply_state",
			);
			expectedDelta.indexes.push(
				"connection_host_supplies:connection_host_supplies_agent_id_association_revision_pk",
			);
			expectedDelta.columns.push(
				...[
					"agent_id",
					"association_revision",
					"authorization_id",
					"client_id",
					"configuration",
					"connection_agent_id",
					"consumer_id",
					"created_at",
					"descriptor",
					"descriptor_digest",
					"execution_id",
					"instance_id",
					"preparation",
					"reauthorization",
					"receipt",
					"registration_key",
					"registration_key_hash",
					"registration_state",
					"revision",
					"revoke_state",
					"supply_attempt_id",
					"supply_state",
					"template",
					"template_digest",
					"updated_at",
					"user_id",
				].map((name) => `connection_manual_installations:${name}`),
			);
			expectedDelta.checks.push(
				...["states", "fixed", "receipt", "descriptor", "identity"].map(
					(name) =>
						`connection_manual_installations:connection_manual_installation_${name}`,
				),
			);
			expectedDelta.indexes.push(
				"connection_manual_installations:connection_manual_installations_pkey",
				...[
					"key_unique",
					"key_hash_unique",
					"supply_unique",
					"client_unique",
					"agent_idx",
				].map(
					(name) =>
						`connection_manual_installations:connection_manual_installation_${name}`,
				),
			);
			expectedDelta.columns.push(
				...[
					"id",
					"issuer",
					"principal_id",
					"user_id",
					"policy_ref",
					"policy_revision",
					"pinned_at",
					"released_at",
					"revision",
					"verification_state",
					"verification_deadline",
					"verified_at",
					"verification_actor_id",
					"verification_reference",
					"suspended_at",
					"overdue_at",
					"release_requested_at",
					"release_reason",
					"release_actor_id",
					"release_reference",
					"rule_revision",
				].map((name) => `connection_principal_pins:${name}`),
				...[
					"id",
					"revision",
					"authorization_id",
					"confirm_command_id",
					"phase_command_id",
					"pin_id",
					"pin_revision",
					"candidate",
					"candidate_digest",
					"claim_owner",
					"claim_fence",
					"attempt_id",
					"expires_at",
					"created_at",
				].map((name) => `connection_principal_pin_receipts:${name}`),
				...[
					"id",
					"revision",
					"authorization_id",
					"confirm_command_id",
					"exchange_command_id",
					"exchange_request_digest",
					"pin_receipt_id",
					"binding",
					"descriptor_digest",
					"commit_digest",
					"claim_owner",
					"claim_fence",
					"attempt_id",
					"expires_at",
					"created_at",
				].map((name) => `connection_manual_install_permits:${name}`),
			);
			expectedDelta.checks.push(
				"connection_principal_pins:connection_principal_pin_identity",
				"connection_principal_pins:connection_principal_pin_rules",
				"connection_principal_pin_receipts:connection_principal_pin_receipt_digest",
				"connection_manual_install_permits:connection_manual_install_permit_digest",
			);
			expectedDelta.indexes.push(
				"connection_principal_pins:connection_principal_pins_pkey",
				"connection_principal_pins:connection_principal_pin_principal_unique",
				"connection_principal_pins:connection_principal_pin_user_unique",
				"connection_principal_pin_receipts:connection_principal_pin_receipts_pkey",
				"connection_principal_pin_receipts:connection_principal_pin_receipt_confirm_unique",
				"connection_manual_install_permits:connection_manual_install_permits_pkey",
				"connection_manual_install_permits:connection_manual_install_permit_authorization_unique",
			);
			expectedDelta.columns.push(
				...["agent_id", "last_revision", "updated_at"].map(
					(name) => `connection_association_generations:${name}`,
				),
			);
			expectedDelta.checks.push(
				"connection_association_generations:connection_association_generation_revision",
			);
			expectedDelta.indexes.push(
				"connection_association_generations:connection_association_generations_pkey",
			);
			expectedDelta.columns.push(
				...[
					"cluster_id",
					"namespace",
					"observed_at",
					"request_inventory",
					"snapshot",
				].map((name) => `operations_resource_snapshots:${name}`),
				...[
					"agent_id",
					"cluster_id",
					"first_seen",
					"kind",
					"last_seen",
					"name",
					"namespace",
					"session_id",
					"uid",
				].map((name) => `operations_resource_identities:${name}`),
			);
			expectedDelta.indexes.push(
				"operations_resource_snapshots:operations_resource_snapshots_cluster_id_namespace_pk",
				"outbox_items:outbox_scope_operation_idx",
				"operations_resource_identities:operations_resource_identities_cluster_id_namespace_uid_pk",
				"operations_resource_identities:operations_identity_agent_idx",
			);
			expectedDelta.columns.push(
				"workload_reconciliations:certificate_reconciliation",
				"workload_reconciliations:attempted_deployment_binding",
				"conversation_stops:executor_drain_required",
			);
			expectedDelta.columns.push(
				"session_sandbox_reserves:executor_startup",
				...[
					"conversation_id",
					"created_at",
					"id",
					"receipt",
					"receipt_digest",
					"resource_fence",
					"sandbox_id",
					"session_generation",
				].map((name) => `session_sandbox_executor_promotions:${name}`),
			);
			expectedDelta.checks.push(
				"session_sandbox_executor_promotions:session_sandbox_executor_promotion_digest",
			);
			expectedDelta.indexes.push(
				"session_sandbox_executor_promotions:session_sandbox_executor_promotion_unique",
				"session_sandbox_executor_promotions:session_sandbox_executor_promotions_pkey",
			);
			expectedDelta.columns.push(
				"conversations:personal_runtime_target",
				"conversation_executions:personal_runtime_target",
				"conversation_executions:personal_submit_fence",
				"conversation_executions:personal_session_ref",
				"conversation_executions:personal_workspace_ref",
				"conversation_executions:personal_previous_execution_id",
				"conversation_executions:managed_runtime_target",
				"workload_reconciliations:registered_pod_uid",
				...["agent_id", "source", "registration"].map(
					(name) => `runtime_target_registrations:${name}`,
				),
			);
			expectedDelta.checks.push(
				"runtime_target_registrations:runtime_target_registration_source",
			);
			expectedDelta.indexes.push(
				"runtime_target_registrations:runtime_target_registrations_agent_id_source_pk",
			);
			const historicalReceipts = "connection_historical_revocation_receipts";
			const historicalTrust = "connection_historical_revocation_trust";
			expectedDelta.columns.push(
				...[
					"id",
					"authorization_id",
					"command_id",
					"target",
					"evidence",
					"administrator_id",
					"created_at",
					"closed_during_archive",
					"supersedes_id",
				].map((name) => `${historicalReceipts}:${name}`),
				...["id", "scope", "kind", "value", "key_thumbprint", "created_at"].map(
					(name) => `${historicalTrust}:${name}`,
				),
			);
			expectedDelta.checks.push(
				`${historicalReceipts}:connection_historical_revocation_binding`,
				`${historicalTrust}:connection_historical_revocation_trust_kind`,
			);
			expectedDelta.indexes.push(
				`${historicalReceipts}:${historicalReceipts}_pkey`,
				`${historicalReceipts}:connection_historical_revocation_install_idx`,
				`${historicalReceipts}:connection_historical_revocation_supersedes_unique`,
				`${historicalTrust}:connection_historical_revocation_trust_pkey`,
				`${historicalTrust}:connection_historical_revocation_trust_scope_unique`,
				`${historicalTrust}:connection_historical_revocation_trust_key_unique`,
				`${historicalReceipts}:connection_historical_revocation_source_unique`,
			);
			// 0101: provider configuration, discovery outbox and admission binding.
			expectedDelta.columns.push(
				"conversation_executions:external_service_id",
				"conversation_executions:external_service_revision",
				"conversation_executions:queued_supplement_message_id",
				...["id", "revision", "url", "credential"].map(
					(name) => `external_service_versions:${name}`,
				),
				...[
					"id",
					"revision",
					"active",
					"verified",
					"model_endpoint_id",
					"enabled_once",
				].map((name) => `external_services:${name}`),
				...[
					"operation_id",
					"actor_id",
					"instance_id",
					"revision",
					"action",
					"expires_at",
					"receipt",
				].map((name) => `external_service_queries:${name}`),
			);
			expectedDelta.indexes.push(
				"conversation_messages:conversation_message_execution_idx",
				"external_service_queries:external_service_queries_expiry",
				"external_service_queries:external_service_queries_pkey",
				"external_service_versions:external_service_versions_id_revision_pk",
				"external_services:external_services_model_endpoint_id_unique",
				"external_services:external_services_pkey",
			);
			expectedDelta.columns.push(
				"conversation_messages:batch_position",
				"conversation_messages:batch_attachments",
				"wecom_receipts:pending_media_hint_key",
			);
			expectedDelta.indexes.push("wecom_receipts:wecom_pending_media_hint");
			expectedDelta.columns.push(
				...[
					"agent_id",
					"service_id",
					"service_revision",
					"revision",
					"override_ref",
					"manual",
				].map((name) => `agent_relay_selections:${name}`),
			);
			expectedDelta.indexes.push(
				"agent_relay_selections:agent_relay_selections_agent_id_service_id_pk",
			);
			// 0110: provider-backed personal Relay authorization selection.
			expectedDelta.columns.push(
				"external_service_versions:relay_authorization",
				...[
					"subject_id",
					"service_id",
					"service_revision",
					"revision",
					"override_ref",
					"manual",
				].map((name) => `personal_relay_selections:${name}`),
				...[
					"ciphertext",
					"service_id",
					"service_revision",
					"authorization_ref",
					"authorization_version",
				].map((name) => `relay_key_versions:${name}`),
			);
			expectedDelta.checks.push(
				"relay_key_versions:relay_key_version_source",
				"relay_key_versions:relay_key_version_ciphertext_binding",
			);
			expectedDelta.indexes.push(
				"personal_relay_selections:personal_relay_selections_subject_id_service_id_pk",
				"relay_key_versions:relay_key_provider_version_unique",
			);
			expectedDelta.columns.push(
				"wecom_receipts:stream_status",
				"wecom_receipts:final_route",
			);
			expectedDelta.checks.push(
				"wecom_receipts:wecom_stream_status",
				"wecom_receipts:wecom_final_route",
			);
			expectedDelta.columns.push("conversations:title");
			expectedDelta.checks.push("conversations:conversation_web_title");
			// 0111 adds durable rotation gates and the closed-round flag.
			expectedDelta.columns.push(
				"conversations:wecom_content_closed",
				"wecom_conversation_rotations:predecessor_execution_id",
				"wecom_conversation_predecessors:conversation_id",
				"wecom_conversation_predecessors:predecessor_execution_id",
				"wecom_conversation_predecessors:created_at",
			);
			expectedDelta.indexes.push(
				"wecom_conversation_predecessors:wecom_conversation_predecessors_pkey",
			);
			// 0103 persists personal runtime selection and discovery support.
			expectedDelta.columns.push(
				"external_service_versions:runtime_discovery",
				...["agent_id", "revision", "owner_id", "service_id", "target"].map(
					(name) => `agent_personal_runtime_bindings:${name}`,
				),
			);
			expectedDelta.checks.push(
				"agent_personal_runtime_bindings:personal_runtime_binding_version",
				"agent_personal_runtime_bindings:personal_runtime_binding_target",
			);
			expectedDelta.indexes.push(
				"agent_personal_runtime_bindings:agent_personal_runtime_bindings_pkey",
			);
			// 0102 persists the busy mode for a mapped conversation rotation.
			expectedDelta.columns.push(
				...[
					"mapping_key",
					"rotation",
					"agent_id",
					"mode",
					"created_at",
					"updated_at",
				].map((name) => `wecom_conversation_busy_modes:${name}`),
				"wecom_receipts:busy_mode",
				"wecom_receipts:busy_command",
			);
			expectedDelta.checks.push(
				"wecom_conversation_busy_modes:wecom_busy_mode_rotation_safe",
				"wecom_conversation_busy_modes:wecom_busy_mode_value",
				"wecom_receipts:wecom_busy_mode_metadata",
			);
			expectedDelta.indexes.push(
				"wecom_conversation_busy_modes:wecom_conversation_busy_modes_mapping_key_rotation_pk",
			);
			expectedDelta.columns.push(
				"agent_maintenance_ssh_grants:actor_id",
				"agent_maintenance_ssh_grants:agent_id",
				"agent_maintenance_ssh_grants:expires_at",
				"agent_maintenance_ssh_grants:token_digest",
				"agents:maintenance_activated_at",
				"agents:maintenance_directory_id",
				"session_sandbox_allocations:maintenance_view_enabled",
				"session_sandbox_allocations:maintenance_directory_id",
				"session_sandbox_allocations:maintenance_view_receipt",
			);
			expectedDelta.indexes.push(
				"agent_maintenance_ssh_grants:agent_maintenance_ssh_grants_pkey",
				"agent_maintenance_ssh_grants:agent_maintenance_ssh_grants_token_digest_unique",
				"agents:agents_maintenance_directory_id_unique",
			);
			// 0097: append-only Runtime safety evidence (#4358 I1, Spec §18.5.1).
			expectedDelta.columns.push(
				...[
					"agent_id",
					"challenge_ref",
					"code",
					"conversation_id",
					"evidence_id",
					"execution_id",
					"kind",
					"record",
					"record_sha256",
					"recorded_at",
				].map((name) => `runtime_safety_evidence:${name}`),
			);
			expectedDelta.checks.push(
				...["code", "digest", "kind", "record_object", "references"].map(
					(name) => `runtime_safety_evidence:runtime_safety_evidence_${name}`,
				),
			);
			expectedDelta.indexes.push(
				"runtime_safety_evidence:runtime_safety_evidence_challenge",
				"runtime_safety_evidence:runtime_safety_evidence_execution",
				"runtime_safety_evidence:runtime_safety_evidence_pkey",
			);
			expectedDelta.columns.push(
				...["user_id", "employee_id", "issuer", "subject", "email"].map(
					(name) => `oidc_employee_accounts:${name}`,
				),
				"oidc_logout_receipts:digest",
				"oidc_logout_receipts:expires_at",
				...["expires_at", "nonce", "verifier", "key"].map(
					(name) => `oidc_login_transactions:${name}`,
				),
			);
			expectedDelta.checks.push("oidc_employee_accounts:oidc_complete_binding");
			expectedDelta.indexes.push(
				...[
					"oidc_bound_subject",
					"oidc_employee_accounts_pkey",
					"oidc_employee_accounts_email_unique",
					"oidc_employee_accounts_employee_id_unique",
				].map((n) => `oidc_employee_accounts:${n}`),
				"oidc_logout_receipts:oidc_logout_receipts_expiry",
				"oidc_logout_receipts:oidc_logout_receipts_pkey",
				"oidc_login_transactions:oidc_login_expiry",
				"oidc_login_transactions:oidc_login_transactions_pkey",
			);
			// 0100: deployment-owned automatic template publication.
			expectedDelta.columns.push(
				...["template_id", "publication_id", "revision"].map(
					(name) => `template_publication_catalog:${name}`,
				),
				...[
					"id",
					"publication_id",
					"batch_ref",
					"agent_id",
					"attempt",
					"target",
					"status",
					"configuration_revision",
					"error_code",
					"created_at",
					"updated_at",
				].map((name) => `template_publication_targets:${name}`),
				...["id", "publication_id", "expires_at"].map(
					(name) => `template_publication_nonces:${name}`,
				),
				...[
					"id",
					"template_id",
					"binding",
					"request_digest",
					"approved_by",
					"status",
					"worker_ready",
					"cursor",
					"discovery_complete",
					"created_at",
					"updated_at",
					"worker_receipt",
					"deployment",
				].map((name) => `template_publications:${name}`),
			);
			expectedDelta.checks.push(
				"template_publication_catalog:template_publication_catalog_revision",
				"template_publication_targets:template_publication_target_attempt_positive",
				"template_publication_targets:template_publication_target_state",
				"template_publications:template_publication_binding",
				"template_publications:template_publication_digest",
				"template_publications:template_publication_state",
			);
			expectedDelta.indexes.push(
				"template_publication_catalog:template_publication_catalog_pkey",
				"template_publication_targets:template_publication_target_attempt",
				"template_publication_targets:template_publication_target_pending",
				"template_publication_targets:template_publication_targets_pkey",
				"template_publication_nonces:template_publication_nonce_expiry",
				"template_publication_nonces:template_publication_nonces_pkey",
				"template_publications:template_publication_template",
				"template_publications:template_publications_pkey",
			);
			expectedDelta.columns.push(
				"conversation_executions:required_checkpoint_sequence",
				"conversation_executions:checkpoint_admission",
				"conversation_executions:checkpoint_result",
				"session_sandbox_allocations:workspace_storage",
				"session_sandbox_allocations:checkpoint_last_sequence",
				"session_sandbox_allocations:checkpoint_state",
			);
			expectedDelta.checks.push(
				"conversation_executions:conversation_execution_checkpoint_binding",
				"conversation_executions:conversation_execution_checkpoint_sequence_safe",
				"session_sandbox_allocations:session_sandbox_checkpoint_sequence_safe",
				"session_sandbox_allocations:session_sandbox_workspace_storage_valid",
			);
			// 0119: durable WeCom control receipts and their native frame reservations.
			expectedDelta.columns.push(
				"wecom_receipts:control_execution_id",
				"wecom_receipts:busy_notice_execution_id",
				"wecom_receipts:busy_notice_started_at",
				"wecom_receipts:stop_unknown_notice_handled",
				"wecom_receipts:control_frame_count",
			);
			expectedDelta.checks.push("wecom_receipts:wecom_control_frame_count");
			expectedDelta.indexes.push("wecom_receipts:wecom_busy_notice_started");
			expectedDelta.columns.push(
				"wecom_receipts:stream_started_at",
				"wecom_receipts:queue_reply_limited",
				"wecom_receipts:stream_revalidation_notice",
				"wecom_receipts:provider_reply_expires_at",
			);
			const recoveryTable = "session_recovery_writer_observations";
			const appendedRecoveryColumns = [
				"ordinary_capacity_sha256",
				"ordinary_namespace_uid",
				"ordinary_revision",
				"ordinary_previous_at",
				"worker_network_mount",
				"worker_network_mount_previous_at",
			];
			expect(
				afterCatalog.catalog.columns
					.filter((column) => column.table_name === recoveryTable)
					.map((column) => column.column_name)
					.slice(-appendedRecoveryColumns.length),
			).toEqual(appendedRecoveryColumns);
			expectedDelta.columns.push(
				...[
					"store_id",
					"process_id",
					"publication_id",
					"pod_uid",
					"component",
					"lease_owner",
					"configuration_sha256",
					"scoped_configuration_sha256",
					"accepting",
					"continuing",
					"conversation_claims",
					"conversation_admissions",
					"reserve_state",
					"sequence",
					"last_at",
					"previous_at",
					"expires_at",
					...appendedRecoveryColumns,
				].map((column) => `${recoveryTable}:${column}`),
			);
			expectedDelta.checks.push(
				...["role", "configuration", "scoped_configuration"].map(
					(name) => `${recoveryTable}:session_recovery_writer_${name}`,
				),
				`${recoveryTable}:ordinary_worker_capacity_sha`,
			);
			expectedDelta.indexes.push(
				`${recoveryTable}:${recoveryTable}_pkey`,
				`${recoveryTable}:session_recovery_writer_pod_idx`,
				`${recoveryTable}:session_recovery_writer_expiry_idx`,
			);
			expect(schemaDelta(catalog, afterCatalog)).toEqual({
				...expectedDelta,
				columns: [
					...expectedDelta.columns,
					"conversation_executions:skill_evidence",
					...[
						"id",
						"dataset_id",
						"version_id",
						"kind",
						"status",
						"expires_at",
						"metadata_expires_at",
						"data",
					].map((column) => `evaluation_derived_objects:${column}`),
					...[
						"id",
						"dataset_id",
						"version_id",
						"principal",
						"status",
						"revision",
						"created_at",
						"metadata_expires_at",
						"data",
					].map((column) => `evaluation_experiments:${column}`),
					...[
						"id",
						"experiment_id",
						"sample_id",
						"variant_id",
						"execution_id",
						"conversation_id",
						"binding",
						"data",
					].map((column) => `evaluation_sample_tasks:${column}`),
					...[
						"id",
						"sample_task_id",
						"result_version",
						"rubric_id",
						"scorer_id",
						"scorer_version",
						"status",
						"revision",
						"data",
					].map((column) => `evaluation_score_intents:${column}`),
					...[
						"execution_id",
						"principal_type",
						"principal_id",
						"agent_id",
						"revision",
						"metadata_expires_at",
						"data",
					].map((column) => `task_feedback:${column}`),
					...["id", "score_id", "revision", "data"].map(
						(column) => `evaluation_score_reviews:${column}`,
					),
					...["id", "scope", "data"].map(
						(column) => `evaluation_datasets:${column}`,
					),
					...["id", "dataset_id", "data"].map(
						(column) => `evaluation_grants:${column}`,
					),
					...["id", "revision", "digest"].map(
						(column) => `evaluation_policies:${column}`,
					),
					...[
						"id",
						"dataset_id",
						"status",
						"expires_at",
						"metadata_expires_at",
						"data",
					].map((column) => `evaluation_versions:${column}`),
					...[
						"id",
						"execution_id",
						"user_id",
						"confirmation_revision",
						"binding",
						"identity_revision",
						"agent_authorization_revision",
						"status",
						"expires_at",
						"revision",
						"created_at",
						"updated_at",
					].map((name) => `connection_installation_authorizations:${name}`),
					...[
						"id",
						"authorization_id",
						"command",
						"idempotency_key",
						"request_digest",
						"status",
						"created_at",
						"updated_at",
						"attempt_id",
						"attempt_owner",
						"attempt_expires_at",
						"delivery_digest",
					].map((name) => `connection_installation_commands:${name}`),
					...[
						"actor_id",
						"agent_id",
						"admission_profile_digest",
						"channel_id",
						"conversation_id",
						"created_at",
						"desired_state",
						"principal_type",
						"resource_fence",
						"resource_name",
						"resource_observation",
						"resource_policy",
						"sandbox_id",
						"session_generation",
						"status",
						"updated_at",
						"workspace_scope",
					].map((name) => `session_sandbox_allocations:${name}`),
					...[
						"scope",
						"agent_id",
						"channel_id",
						"revision",
						"expires_at",
						"max_bytes",
						"media_types",
						"idempotency_key",
						"request_digest",
						"updated_at",
						"updated_by",
					].map((name) => `file_limit_declarations:${name}`),
					...[
						"agent_id",
						"created_at",
						"mapping_key",
						"rotation",
						"updated_at",
					].map((name) => `wecom_conversation_rotations:${name}`),
					"wecom_receipts:media_rejection_max_bytes",
					"wecom_receipts:media_rejection_reason",
					...[
						"created_at",
						"file_id",
						"kind",
						"ordinal",
						"receipt_id",
						"status",
						"updated_at",
					].map((name) => `wecom_receipt_media:${name}`),
				].sort(),
				checks: [
					...expectedDelta.checks,
					...[
						"status_valid",
						"revision_safe",
						"binding_user",
						"binding_execution",
						"ids_nonempty",
					].map(
						(name) =>
							`connection_installation_authorizations:connection_installation_${name}`,
					),
					...[
						"command_valid",
						"delivery_valid",
						"digest_valid",
						"delivery_digest_valid",
					].map(
						(name) =>
							`connection_installation_commands:connection_installation_${name}`,
					),
					"connection_installation_commands:connection_installation_attempt_binding",
					"conversation_audit_events:conversation_audit_details_binding",
					"conversation_audit_events:conversation_audit_execution_binding",
					...[
						"desired_state_valid",
						"generation_safe",
						"id_uuid",
						"resource_binding",
						"resource_fence_safe",
						"status_valid",
						"workspace_binding",
					].map(
						(name) => `session_sandbox_allocations:session_sandbox_${name}`,
					),
					...[
						"scope_valid",
						"binding",
						"revision_safe",
						"max_bytes_safe",
						"media_types_array",
						"idempotency_key_non_empty",
						"request_digest_hex",
						"updated_by_non_empty",
					].map(
						(name) => `file_limit_declarations:file_limit_declaration_${name}`,
					),
					"wecom_conversation_rotations:wecom_conversation_rotation_positive",
					"wecom_receipts:wecom_acceptance_status",
					"wecom_receipts:wecom_media_rejection",
					"wecom_receipts:wecom_stream_frame_seq",
					...["kind", "ordinal", "status"].map(
						(name) => `wecom_receipt_media:wecom_receipt_media_${name}`,
					),
				].sort(),
				indexes: [
					...expectedDelta.indexes,
					"task_feedback:task_feedback_pkey",
					"task_feedback:task_feedback_metadata_expiry_idx",
					"conversation_executions:execution_feedback_actor_window_idx",
					"conversation_executions:execution_feedback_owner_window_idx",
					"conversation_events:execution_model_fact_sequence_idx",
					"conversation_events:conversation_event_terminal_cursor_idx",
					"evaluation_derived_objects:evaluation_derived_objects_pkey",
					"evaluation_derived_objects:evaluation_derived_expiry",
					"evaluation_experiments:evaluation_experiments_pkey",
					"evaluation_experiments:evaluation_experiments_principal",
					"evaluation_sample_tasks:evaluation_sample_tasks_pkey",
					"evaluation_sample_tasks:evaluation_sample_variant_unique",
					"evaluation_sample_tasks:evaluation_sample_execution_unique",
					"evaluation_score_intents:evaluation_score_intents_pkey",
					"evaluation_score_intents:evaluation_score_intent_unique",
					"evaluation_score_reviews:evaluation_score_reviews_pkey",
					"evaluation_score_reviews:evaluation_score_reviews_score",
					"evaluation_datasets:evaluation_datasets_pkey",
					"evaluation_grants:evaluation_grants_pkey",
					"evaluation_grants:evaluation_grants_dataset",
					"evaluation_policies:evaluation_policies_pkey",
					"evaluation_versions:evaluation_versions_pkey",
					"evaluation_versions:evaluation_versions_dataset",
					"evaluation_versions:evaluation_versions_expiry",
					"connection_installation_authorizations:connection_installation_authorizations_pkey",
					"connection_installation_authorizations:connection_installation_user_execution_idx",
					"connection_installation_commands:connection_installation_commands_pkey",
					"connection_installation_commands:connection_installation_command_key_unique",
					"connection_installation_commands:connection_installation_pending_idx",
					...[
						"allocations_pkey",
						"conversation_unique",
						"resource_unique",
						"workspace_unique",
					].map(
						(name) => `session_sandbox_allocations:session_sandbox_${name}`,
					),
					"file_limit_declarations:file_limit_declarations_scope_agent_id_channel_id_pk",
					"wecom_conversation_rotations:wecom_conversation_rotations_pkey",
					"wecom_receipt_media:wecom_receipt_media_file",
					"wecom_receipt_media:wecom_receipt_media_receipt_id_ordinal_pk",
					"wecom_receipts:wecom_receipt_execution",
				].sort(),
			});
			expect(
				await client`select count(*)::int as count from platform.session_sandbox_allocations`,
			).toEqual([{ count: 0 }]);
			expect(
				await client`select count(*)::int as count from platform.conversation_executions
					where sandbox_id is not null or accepted_original_host_session_ref is not null
						or required_checkpoint_sequence is not null or checkpoint_admission is not null
						or checkpoint_result is not null or skill_evidence is not null`,
			).toEqual([{ count: 0 }]);
			expect(await records(kind !== "original27")).toEqual(data);
			await builtStore.migratePlatformDatabase({ databaseUrl });
			expect(await history()).toEqual(after);
			expect(await relayCatalog()).toEqual(afterCatalog);
			expect(await records(kind !== "original27")).toEqual(data);
		},
	);

	it("serializes concurrent default source and compiled consumers into one Relay publication", async () => {
		await prepareHistory("current29");
		const before = await history();
		await Promise.all([
			migratePlatformDatabase({ databaseUrl }),
			builtStore.migratePlatformDatabase({ databaseUrl }),
		]);
		const after = await history();
		expect(after.slice(0, before.length)).toEqual(before);
		expect(after).toHaveLength(
			before.length +
				migrations.filter((migration) => migration.folderMillis >= relayWhen)
					.length,
		);
		const catalog = await relayCatalog();
		await builtStore.migratePlatformDatabase({ databaseUrl });
		expect(await history()).toEqual(after);
		expect(await relayCatalog()).toEqual(catalog);
	});

	it.each(["original27", "task28"] as const)(
		"rejects lost Relay tables after actual %s history instead of recreating authority",
		async (kind) => {
			await prepareHistory(kind);
			await seedOriginalRecords(kind === "task28");
			await client`drop table platform.relay_key_versions cascade`;
			await client`drop table platform.relay_key_subjects cascade`;
			const before = await history();
			const catalog = await relayCatalog();
			const execution =
				await client`select to_jsonb(t)::text as record from platform.conversation_executions t`;
			await expect(
				builtStore.migratePlatformDatabase({ databaseUrl }),
			).rejects.toThrow(/^Platform migration failed$/);
			expect(await history()).toEqual(before);
			expect(await relayCatalog()).toEqual(catalog);
			expect(
				await client`select to_jsonb(t)::text as record from platform.conversation_executions t`,
			).toEqual(execution);
			expect(
				await client`select to_regclass('platform.relay_key_subjects') as subjects, to_regclass('platform.relay_key_versions') as versions`,
			).toEqual([{ subjects: null, versions: null }]);
			expect(
				await client`select id from platform_migrations.history where created_at = ${relayWhen}`,
			).toHaveLength(0);
		},
	);

	it.each([
		"partial",
		"unregistered",
		"wrong-column",
		"missing-check",
		"missing-index",
		"unvalidated-fk",
	] as const)(
		"rejects %s authority without changing history, catalog or original rows",
		async (fault) => {
			await prepareHistory(fault === "partial" ? "current29" : "original27");
			if (fault === "partial") {
				await client`create table platform.relay_key_subjects (purpose text, subject_id text)`;
			} else {
				await seedOriginalRecords(false);
				if (fault === "unregistered") {
					await client`delete from platform_migrations.history where created_at = 1790738152673`;
				} else if (fault === "wrong-column") {
					await client`alter table platform.relay_key_subjects alter column last_version set default 1`;
				} else if (fault === "missing-check") {
					await client`alter table platform.relay_key_versions drop constraint relay_key_version_ciphertext_binding`;
				} else if (fault === "missing-index") {
					await client`drop index platform.relay_key_version_key_id_unique`;
				} else {
					await client`alter table platform.relay_key_versions drop constraint relay_key_version_subject_fk`;
					await client`alter table platform.relay_key_versions add constraint relay_key_version_subject_fk
						foreign key (purpose, subject_id) references platform.relay_key_subjects (purpose, subject_id) not valid`;
				}
			}
			const before = await history();
			const catalog = await relayCatalog();
			const data = fault === "partial" ? null : await records();
			await expect(
				builtStore.migratePlatformDatabase({ databaseUrl }),
			).rejects.toThrow(/^Platform migration failed$/);
			expect(await history()).toEqual(before);
			expect(await relayCatalog()).toEqual(catalog);
			if (data) expect(await records()).toEqual(data);
		},
	);

	it.each(["unknown", "changed", "duplicate"] as const)(
		"rejects %s history before creating Relay authority",
		async (fault) => {
			await prepareHistory("current29");
			if (fault === "unknown") {
				await client`insert into platform_migrations.history (hash, created_at) values (${"f".repeat(64)}, ${relayWhen - 1})`;
			} else if (fault === "changed") {
				await client`update platform_migrations.history set hash = ${"f".repeat(64)} where created_at = ${migrations[24]?.folderMillis ?? 0}`;
			} else {
				await client`insert into platform_migrations.history (hash, created_at)
					select hash, created_at from platform_migrations.history order by id desc limit 1`;
			}
			const before = await history();
			const catalog = await relayCatalog();
			await expect(
				builtStore.migratePlatformDatabase({ databaseUrl }),
			).rejects.toThrow(/^Platform migration failed$/);
			expect(await history()).toEqual(before);
			expect(await relayCatalog()).toEqual(catalog);
		},
	);

	it.each(["immediate-history", "deferred-history", "later-sql"] as const)(
		"rolls back both new Relay tables and history on %s failure",
		async (fault) => {
			await prepareHistory("current29");
			if (fault === "later-sql") {
				journal = JSON.parse(
					await readFile(resolve(sourceFolder, "meta/_journal.json"), "utf8"),
				);
				journal.entries.push({
					idx: 31,
					when: relayWhen + 1,
					tag: "0031_controlled_failure",
					version: "7",
					breakpoints: true,
				});
				await writeFile(
					resolve(folder, "0031_controlled_failure.sql"),
					"select 1 / 0;",
				);
				await writeJournal();
			} else {
				await client.unsafe(`create function platform_migrations.reject_relay_history() returns trigger
					language plpgsql as $$ begin if NEW.created_at = ${relayWhen} then
						raise exception 'controlled-relay-history-failure'; end if; return NEW; end $$`);
				await client.unsafe(
					fault === "deferred-history"
						? "create constraint trigger reject_relay_history after insert on platform_migrations.history deferrable initially deferred for each row execute function platform_migrations.reject_relay_history()"
						: "create trigger reject_relay_history before insert on platform_migrations.history for each row execute function platform_migrations.reject_relay_history()",
				);
			}
			const before = await history();
			const catalog = await relayCatalog();
			await expect(
				builtStore.migratePlatformDatabase({
					databaseUrl,
					...(fault === "later-sql" ? { migrationsFolder: folder } : {}),
				}),
			).rejects.toThrow(/^Platform migration failed$/);
			expect(await history()).toEqual(before);
			expect(await relayCatalog()).toEqual(catalog);
		},
	);
});
