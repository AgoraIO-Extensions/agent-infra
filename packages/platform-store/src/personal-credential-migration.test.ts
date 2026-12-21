import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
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
import { migratePlatformDatabase } from "./migrate.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
const migrationsFolder = resolve(
	import.meta.dirname,
	"../../../migrations/platform",
);
const legacyAuthority = await readFile(
	new URL("../test/fixtures/0026_ldap_identity_authority.sql", import.meta.url),
	"utf8",
);
const legacyHash =
	"714286ee36c08852ec532462e180ab83539af6b7619eed38c8f37e0d0ee665f7";
const legacyWhen = 1790724095107;
let database: PostgresTestDatabase;
let client: ReturnType<typeof postgres>;
let temporaryRoot: string;
let prefixFolder: string;
let prefixLength: number;
let appendedHistory: { hash: string; created_at: string }[];

interface SourceConstraint {
	columns?: string[];
	columnsFrom?: string[];
	columnsTo?: string[];
	tableTo?: string;
}
interface SourceSchemaDelta {
	columns: Record<string, { type: string; notNull: boolean }>;
	constraints: {
		compositePrimaryKeys: Record<string, SourceConstraint>;
		foreignKeys: Record<string, SourceConstraint>;
		uniqueConstraints: Record<string, SourceConstraint>;
		checkConstraints: Record<string, { value: string }>;
		indexes: Record<
			string,
			{
				isUnique: boolean;
				method: string;
				columns: { expression: string }[];
				where?: string;
			}
		>;
	};
}

async function checkpointSchema() {
	const columns =
		await client`select c.relname as table_name, a.attname as name,
		format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null,
		pg_get_expr(d.adbin, d.adrelid) as default_expression
		from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid=a.attrelid
		join pg_catalog.pg_namespace n on n.oid=c.relnamespace
		left join pg_catalog.pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum
		where n.nspname='platform' and c.relkind='r' and a.attnum>0 and not a.attisdropped
		order by c.relname, a.attnum`;
	const constraints =
		await client`select c.relname as table_name, k.conname as name,
		k.contype as kind, k.convalidated as validated, pg_get_constraintdef(k.oid) as definition,
		array(select a.attname from unnest(k.conkey) with ordinality key(attnum, ord)
			join pg_catalog.pg_attribute a on a.attrelid=c.oid and a.attnum=key.attnum order by key.ord) as columns,
		f.relname as foreign_table,
		array(select a.attname from unnest(k.confkey) with ordinality key(attnum, ord)
			join pg_catalog.pg_attribute a on a.attrelid=f.oid and a.attnum=key.attnum order by key.ord) as foreign_columns
		from pg_catalog.pg_constraint k join pg_catalog.pg_class c on c.oid=k.conrelid
		join pg_catalog.pg_namespace n on n.oid=c.relnamespace
		left join pg_catalog.pg_class f on f.oid=k.confrelid
		where n.nspname='platform' order by c.relname, k.conname`;
	const indexes =
		await client`select c.relname as table_name, i.relname as name,
		ix.indisunique as is_unique, m.amname as method,
		array(select a.attname from unnest(ix.indkey) with ordinality key(attnum, ord)
			join pg_catalog.pg_attribute a on a.attrelid=c.oid and a.attnum=key.attnum order by key.ord) as columns,
		pg_get_expr(ix.indpred, ix.indrelid) as predicate, pg_get_indexdef(i.oid) as definition
		from pg_catalog.pg_index ix join pg_catalog.pg_class c on c.oid=ix.indrelid
		join pg_catalog.pg_namespace n on n.oid=c.relnamespace
		join pg_catalog.pg_class i on i.oid=ix.indexrelid
		join pg_catalog.pg_am m on m.oid=i.relam
		where n.nspname='platform' order by c.relname, i.relname`;
	const enums = await client`select t.typname as name,
		array_agg(e.enumlabel order by e.enumsortorder) as values
		from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid=t.typnamespace
		join pg_catalog.pg_enum e on e.enumtypid=t.oid
		where n.nspname='platform' group by t.typname order by t.typname`;
	return { columns, constraints, indexes, enums };
}

async function history() {
	return client`select id, hash, created_at::text as created_at
		from platform_migrations.history order by id`;
}

beforeAll(async () => {
	expect(createHash("sha256").update(legacyAuthority).digest("hex")).toBe(
		legacyHash,
	);
	temporaryRoot = await mkdtemp(
		resolve(tmpdir(), "agent-infra-personal-upgrade-"),
	);
	prefixFolder = resolve(temporaryRoot, "platform");
	await cp(migrationsFolder, prefixFolder, { recursive: true });
	const journal = JSON.parse(
		await readFile(resolve(prefixFolder, "meta/_journal.json"), "utf8"),
	) as { entries: { idx: number; tag: string; when: number }[] };
	const appendEntries = journal.entries.filter((entry) => entry.idx >= 29);
	expect(appendEntries.map(({ idx, tag }) => ({ idx, tag }))).toEqual([
		{ idx: 29, tag: "0029_platform_user_disables" },
		{ idx: 30, tag: "0030_relay_key_authority_compatibility" },
		{ idx: 31, tag: "0031_accepted_execution_key" },
		{ idx: 32, tag: "0032_typed_task_principal" },
		{ idx: 33, tag: "0033_typed_generation_principal" },
		{ idx: 34, tag: "0034_task_status_event_source" },
		{ idx: 35, tag: "0035_session_sandbox_allocations" },
		{ idx: 36, tag: "0036_ldap_identity_ids" },
		{ idx: 37, tag: "0037_browser_session_principal" },
		{ idx: 38, tag: "0038_browser_session_absolute_expiry" },
		{ idx: 39, tag: "0039_skill_hub" },
		{ idx: 40, tag: "0040_agent_configuration_v3" },
		{ idx: 41, tag: "0041_skill_version_integrity" },
		{ idx: 42, tag: "0042_agent_api_creation" },
		{ idx: 43, tag: "0043_platform_cancellation_event" },
		{ idx: 44, tag: "0044_platform_cancellation_status_required" },
		{ idx: 45, tag: "0045_skill_hub_organization_scope" },
		{ idx: 46, tag: "0046_commit_wakeups" },
		{ idx: 47, tag: "0047_skill_agent_binding_revision" },
		{ idx: 48, tag: "0048_skill_agent_binding_history" },
		{ idx: 49, tag: "0049_connection_installation_authorization" },
		{ idx: 50, tag: "0050_connection_installation_attempts" },
		{ idx: 51, tag: "0051_connection_installation_attempt_expiry" },
		{ idx: 52, tag: "0052_stop_confirmation_deadline" },
		{ idx: 53, tag: "0053_conversation_audit_execution_index" },
		{ idx: 54, tag: "0054_skill_agent_binding_applied_receipt" },
		{ idx: 55, tag: "0055_platform_execution_failure_events" },
		{ idx: 56, tag: "0056_wecom_connection_authorization" },
		{ idx: 57, tag: "0057_trace_context" },
		{ idx: 58, tag: "0058_accepted_original_host" },
		{ idx: 59, tag: "0059_skill_project_content" },
		{ idx: 60, tag: "0060_file_limit_declarations" },
		{ idx: 61, tag: "0061_wecom_conversation_rotation" },
		{ idx: 62, tag: "0062_wecom_inbound_media" },
		{ idx: 63, tag: "0063_wecom_outbound_media" },
		{ idx: 64, tag: "0064_execution_unknown_since" },
		{ idx: 65, tag: "0065_wecom_receipt_execution" },
		{ idx: 66, tag: "0066_wecom_stream_frame_seq" },
		{ idx: 67, tag: "0067_configuration_runtime_revision" },
		{ idx: 68, tag: "0068_database_jit_off" },
		{ idx: 69, tag: "0069_evaluation_data" },
		{ idx: 70, tag: "0070_evaluation_experiments" },
		{ idx: 71, tag: "0071_evaluation_analysis_feedback" },
		{ idx: 72, tag: "0072_session_sandbox_reserves" },
		{ idx: 73, tag: "0073_session_admission_profile" },
		{ idx: 74, tag: "0074_reserve_replenishment_timing" },
		{ idx: 75, tag: "0075_workspace_snapshots" },
		{ idx: 76, tag: "0076_workspace_snapshot_upload_reservations" },
		{ idx: 77, tag: "0077_snapshot_upload_admission" },
		{ idx: 78, tag: "0078_workspace_snapshot_upload_objects" },
		{ idx: 79, tag: "0079_connection_consumer_registrations" },
		{ idx: 80, tag: "0080_connection_consumer_disables" },
		{ idx: 81, tag: "0081_connection_manual_associations" },
		{ idx: 82, tag: "0082_operations_resource_snapshots" },
		{ idx: 83, tag: "0083_operations_resource_identities" },
		{ idx: 84, tag: "0084_connection_machine_client_bindings" },
		{ idx: 85, tag: "0085_conversation_event_terminal_cursor" },
		{ idx: 86, tag: "0086_workload_certificate_reconciliation" },
		{ idx: 87, tag: "0087_operations_request_inventory" },
		{ idx: 88, tag: "0088_session_workspace_reclamation_read" },
		{ idx: 89, tag: "0089_operations_outbox_scope" },
		{ idx: 90, tag: "0090_executor_stop_drain" },
		{ idx: 91, tag: "0091_connection_host_supplies" },
		{ idx: 92, tag: "0092_executor_reserve_startup" },
		{ idx: 93, tag: "0093_connection_manual_descriptor" },
		{ idx: 94, tag: "0094_connection_manual_confirm" },
		{ idx: 95, tag: "0095_connection_manual_permit" },
		{ idx: 96, tag: "0096_connection_principal_pin_rules" },
		{ idx: 97, tag: "0097_runtime_safety_evidence" },
		{ idx: 98, tag: "0098_oidc_employee_accounts" },
		{ idx: 99, tag: "0099_oidc_logout_receipts" },
		{ idx: 100, tag: "0100_template_auto_publications" },
		{ idx: 101, tag: "0101_external_services" },
		{ idx: 102, tag: "0102_wecom_busy_modes" },
		{ idx: 103, tag: "0103_personal_runtime_bindings" },
		{ idx: 104, tag: "0104_agent_maintenance_directory" },
		{ idx: 105, tag: "0105_scoped_template_publication_source" },
		{ idx: 106, tag: "0106_personal_runtime_dispatch" },
		{ idx: 107, tag: "0107_runtime_target_registrations" },
		{ idx: 108, tag: "0108_connection_historical_revocation" },
		{ idx: 109, tag: "0109_personal_api_relay_key" },
		{ idx: 110, tag: "0110_personal_relay_selection" },
		{ idx: 111, tag: "0111_wecom_conversation_predecessor" },
		{ idx: 112, tag: "0112_wecom_batch_input" },
		{ idx: 113, tag: "0113_wecom_final_route" },
		{ idx: 114, tag: "0114_personal_runtime_continuation" },
		{ idx: 115, tag: "0115_agent_relay_selection" },
		{ idx: 116, tag: "0116_web_conversation_title" },
		{ idx: 117, tag: "0117_workspace_checkpoints" },
		{ idx: 118, tag: "0118_connection_historical_revocation_trust" },
		{ idx: 119, tag: "0119_wecom_control_notices" },
		{ idx: 120, tag: "0120_wecom_native_stream_window" },
		{ idx: 121, tag: "0121_session_workspace_retention_read" },
		{ idx: 122, tag: "0122_connection_same_principal_reauthorization" },
		{ idx: 123, tag: "0123_session_recovery_writer_observations" },
		{ idx: 124, tag: "0124_ordinary_worker_readback" },
		{ idx: 125, tag: "0125_template_publication_deployment" },
		{ idx: 126, tag: "0126_workload_attempted_deployment_binding" },
		{ idx: 127, tag: "0127_worker_network_mount" },
		{ idx: 128, tag: "0128_skill_execution_evidence" },
	]);
	appendedHistory = await Promise.all(
		appendEntries.map(async (entry) => ({
			hash: createHash("sha256")
				.update(
					await readFile(resolve(migrationsFolder, `${entry.tag}.sql`), "utf8"),
				)
				.digest("hex"),
			created_at: String(entry.when),
		})),
	);
	journal.entries = journal.entries.filter(
		(entry: { idx: number }) => entry.idx <= 24,
	);
	prefixLength = journal.entries.length;
	expect(prefixLength).toBe(25);
	await writeFile(
		resolve(prefixFolder, "meta/_journal.json"),
		JSON.stringify(journal),
	);
	database = await startPostgresTestDatabase("personal-credential-upgrade");
	client = postgres(database.databaseUrl, { max: 1 });
});

beforeEach(async () => {
	// This database belongs to this test, never to the retained acceptance service.
	await client`drop schema if exists platform_reclamation_read cascade`;
	await client`drop schema if exists platform cascade`;
	await client`drop schema if exists platform_migrations cascade`;
	await migrate(drizzle(client), {
		migrationsFolder: prefixFolder,
		migrationsSchema: "platform_migrations",
		migrationsTable: "history",
	});
});

afterAll(async () => {
	await client?.end();
	await database?.stop();
	if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
});

describe("personal credential disable authority append", () => {
	it("appends current disable migration to a reconstructed Task28 checkpoint and preserves data on repeat", async () => {
		const checkpoint = JSON.parse(
			await readFile(
				new URL(
					"../test/fixtures/task28-source-checkpoint.json",
					import.meta.url,
				),
				"utf8",
			),
		) as {
			classification: string;
			sourceRevision: string;
			sourceSnapshotSHA256: string;
			postStateSQLSHA256: string;
			expectedHistory: {
				idx: number;
				tag: string;
				when: number;
				sha256: string;
			}[];
			expectedSchemaDelta: Record<string, SourceSchemaDelta>;
			executionStatusEnum: string[];
			seedRowCounts: Record<string, number>;
			seedReferenceIdentities: Record<string, Record<string, string>>;
			newMigration: { tag: string; when: number; sqlSHA256: string };
		};
		expect(checkpoint.classification).toContain("synthetic");
		const postStateSQL = await readFile(
			new URL("../test/fixtures/task28-post-state.sql", import.meta.url),
			"utf8",
		);
		expect(createHash("sha256").update(postStateSQL).digest("hex")).toBe(
			checkpoint.postStateSQLSHA256,
		);
		const prefixHistory = await history();
		expect(
			prefixHistory.map((row) => ({
				hash: row.hash,
				created_at: row.created_at,
			})),
		).toEqual(
			checkpoint.expectedHistory
				.slice(0, 25)
				.map((row) => ({ hash: row.sha256, created_at: String(row.when) })),
		);
		// Static final-state DDL and synthetic rows only. Each statement commits so
		// PostgreSQL's newly added enum value is usable by subsequent seed INSERTs.
		for (const statement of postStateSQL.split("--> statement-breakpoint")) {
			await client.unsafe(statement);
		}
		const schema = await checkpointSchema();
		for (const [qualifiedTable, delta] of Object.entries(
			checkpoint.expectedSchemaDelta,
		)) {
			const table = qualifiedTable.replace("platform.", "");
			for (const [name, column] of Object.entries(delta.columns)) {
				const actual = schema.columns.find(
					(row) => row.table_name === table && row.name === name,
				);
				expect(actual, `${table}.${name}`).toBeDefined();
				expect(actual?.type.replace("character varying", "varchar")).toBe(
					column.type,
				);
				expect(actual?.not_null).toBe(column.notNull);
			}
			for (const [category, kind] of [
				["compositePrimaryKeys", "p"],
				["foreignKeys", "f"],
				["uniqueConstraints", "u"],
			] as const) {
				for (const [name, expected] of Object.entries(
					delta.constraints[category],
				)) {
					const actual = schema.constraints.find(
						(row) => row.table_name === table && row.name === name,
					);
					expect(actual).toMatchObject({
						kind,
						validated: true,
						columns: expected.columns ?? expected.columnsFrom,
					});
					if (kind === "f")
						expect(actual).toMatchObject({
							foreign_table: expected.tableTo,
							foreign_columns: expected.columnsTo,
						});
				}
			}
			for (const [name, expected] of Object.entries(
				delta.constraints.checkConstraints,
			)) {
				const actual = schema.constraints.find(
					(row) => row.table_name === table && row.name === name,
				);
				expect(actual).toMatchObject({ kind: "c", validated: true });
				// Catalog deparsing changes BETWEEN/IN syntax. Keep actual definitions
				// in evidence and verify every source literal and bound column survives.
				for (const literal of expected.value.matchAll(/'([^']*)'/g))
					expect(actual?.definition).toContain(literal[1]);
				for (const column of schema.columns.filter(
					(row) => row.table_name === table,
				)) {
					if (expected.value.includes(`"${column.name}"`))
						expect(actual?.definition).toContain(column.name);
				}
			}
			for (const [name, expected] of Object.entries(
				delta.constraints.indexes,
			)) {
				const actual = schema.indexes.find(
					(row) => row.table_name === table && row.name === name,
				);
				expect(actual).toMatchObject({
					is_unique: expected.isUnique,
					method: expected.method,
					columns: expected.columns.map((column) => column.expression),
				});
				if (expected.where)
					expect(actual?.predicate).toBe("(task_wait_order IS NOT NULL)");
			}
		}
		expect(
			schema.enums.find((row) => row.name === "conversation_execution_status")
				?.values,
		).toEqual(checkpoint.executionStatusEnum);
		expect(
			schema.constraints.find(
				(row) =>
					row.table_name === "platform_user_disables" && row.kind === "p",
			)?.columns,
		).toEqual(["user_id"]);
		// These four history rows describe a synthetic checkpoint. They do not
		// claim this test executed the frozen chain or exported the original DB.
		for (const row of checkpoint.expectedHistory.slice(25)) {
			await client`insert into platform_migrations.history (hash, created_at) values (${row.sha256}, ${row.when})`;
		}
		const snapshot = async () => {
			const data: Record<string, unknown[]> = {};
			for (const table of Object.keys(checkpoint.seedRowCounts)) {
				expect(table).toMatch(/^[a-z_]+$/);
				data[table] = (
					await client.unsafe(
						`select to_jsonb(t) as row from platform.${table} t order by to_jsonb(t)::text`,
					)
				).map((row) => row.row);
			}
			return {
				history: await history(),
				schema: await checkpointSchema(),
				data,
			};
		};
		const before = await snapshot();
		expect(before.history).toHaveLength(29);
		expect(before.history.slice(0, 25)).toEqual(prefixHistory);
		expect(
			before.history.map((row) => ({
				hash: row.hash,
				created_at: row.created_at,
			})),
		).toEqual(
			checkpoint.expectedHistory.map((row) => ({
				hash: row.sha256,
				created_at: String(row.when),
			})),
		);
		for (const [table, count] of Object.entries(checkpoint.seedRowCounts)) {
			expect(before.data[table]).toHaveLength(count);
			expect(before.data[table]).toEqual(
				expect.arrayContaining([
					expect.objectContaining(checkpoint.seedReferenceIdentities[table]),
				]),
			);
		}
		const currentSQL = await readFile(
			resolve(migrationsFolder, `${checkpoint.newMigration.tag}.sql`),
			"utf8",
		);
		expect(createHash("sha256").update(currentSQL).digest("hex")).toBe(
			checkpoint.newMigration.sqlSHA256,
		);
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		const after = await snapshot();
		expect(after.history).toHaveLength(29 + appendedHistory.length);
		expect(after.history.slice(0, 29)).toEqual(before.history);
		expect(after.history[29]).toMatchObject({
			hash: checkpoint.newMigration.sqlSHA256,
			created_at: String(checkpoint.newMigration.when),
		});
		expect(
			after.history
				.slice(29)
				.map(({ hash, created_at }) => ({ hash, created_at })),
		).toEqual(appendedHistory);
		const withoutTypedPrincipal = (data: typeof before.data) =>
			Object.fromEntries(
				Object.entries(data).map(([table, rows]) => [
					table,
					rows.map((row) => {
						if (!row || typeof row !== "object") return row;
						const copy = { ...(row as Record<string, unknown>) };
						if (table === "agent_applications") {
							delete copy.creation_channel;
							delete copy.creator_principal_type;
							delete copy.creator_principal_id;
						}
						if (table === "outbox_items") delete copy.trace_parent;
						if (table === "relay_key_versions") {
							delete copy.service_id;
							delete copy.service_revision;
							delete copy.authorization_ref;
							delete copy.authorization_version;
						}
						if (
							table === "conversation_stops" &&
							"executor_drain_required" in copy
						) {
							expect(copy.executor_drain_required).toBe(false);
							delete copy.executor_drain_required;
						}
						// #3078：迁移把已有修订的 Runtime 修订回填为自身修订号。
						if (table === "agent_configuration_revisions") {
							if ("runtime_revision" in copy)
								expect(copy.runtime_revision).toBe(copy.revision);
							delete copy.runtime_revision;
						}
						delete copy.principal_type;
						if (table === "conversation_executions") {
							if ("sandbox_id" in copy) expect(copy.sandbox_id).toBeNull();
							delete copy.sandbox_id;
							if ("accepted_original_host_session_ref" in copy)
								expect(copy.accepted_original_host_session_ref).toBeNull();
							delete copy.accepted_original_host_session_ref;
							// #3373：迁移前没有 unknown 的 Execution，新列保持为空。
							if ("unknown_since" in copy)
								expect(copy.unknown_since).toBeNull();
							delete copy.unknown_since;
						}
						return copy;
					}),
				]),
			);
		const expectedData = withoutTypedPrincipal(before.data);
		if (!expectedData.agents) throw new Error("Missing checkpoint agents");
		expectedData.agents = expectedData.agents.map((row) => ({
			...(row as Record<string, unknown>),
			maintenance_activated_at: null,
			maintenance_directory_id: expect.stringMatching(
				/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/,
			),
		}));
		if (!expectedData.conversations)
			throw new Error("Missing historical Conversation snapshot");
		expectedData.conversations = expectedData.conversations.map((row) => ({
			...(row as Record<string, unknown>),
			personal_runtime_target: null,
			wecom_content_closed: false,
			title: "Synthetic historical input",
		}));
		if (!expectedData.conversation_messages)
			throw new Error("Missing checkpoint messages");
		expectedData.conversation_messages = expectedData.conversation_messages.map(
			(row) => ({
				...(row as Record<string, unknown>),
				batch_position: null,
				batch_attachments: null,
			}),
		);
		if (!expectedData.conversation_executions)
			throw new Error("Missing historical Execution snapshot");
		// 历史 Execution 保留原字段，后续迁移增加的可空字段保持 NULL。
		expectedData.conversation_executions =
			expectedData.conversation_executions.map((row) => ({
				...(row as Record<string, unknown>),
				terminal_observed_at: null,
				external_service_id: null,
				external_service_revision: null,
				managed_runtime_target: null,
				queued_supplement_message_id: null,
				personal_runtime_target: null,
				personal_submit_fence: null,
				personal_session_ref: null,
				personal_workspace_ref: null,
				personal_previous_execution_id: null,
				required_checkpoint_sequence: null,
				checkpoint_admission: null,
				checkpoint_result: null,
				skill_evidence: null,
			}));
		expect(withoutTypedPrincipal(after.data)).toEqual(expectedData);
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		const repeated = await snapshot();
		expect(repeated).toEqual(after);
		const evidencePath = process.env.PERSONAL_CREDENTIAL_UPGRADE_EVIDENCE;
		if (evidencePath) {
			await writeFile(
				evidencePath,
				JSON.stringify(
					{
						classification: checkpoint.classification,
						sourceRevision: checkpoint.sourceRevision,
						sourceSnapshotSHA256: checkpoint.sourceSnapshotSHA256,
						postStateSQLSHA256: checkpoint.postStateSQLSHA256,
						sourceDerivedHistoryExpectation: checkpoint.expectedHistory,
						actualNewPostgres: { before, after, repeated },
						fingerprints: [before, after, repeated].map((state) => ({
							schemaSHA256: createHash("sha256")
								.update(JSON.stringify(state.schema))
								.digest("hex"),
							dataSHA256: createHash("sha256")
								.update(JSON.stringify(state.data))
								.digest("hex"),
						})),
					},
					null,
					2,
				),
			);
		}
	});

	it("upgrades fresh main without rewriting its history and remains repeatable", async () => {
		const originalHistory = await history();
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		const upgradedHistory = await history();
		expect(upgradedHistory).toHaveLength(prefixLength + appendedHistory.length);
		expect(upgradedHistory.slice(0, prefixLength)).toEqual(originalHistory);
		expect(
			upgradedHistory
				.slice(prefixLength)
				.map(({ hash, created_at }) => ({ hash, created_at })),
		).toEqual(appendedHistory);
		await client`insert into platform.platform_user_disables (user_id) values ('user_alice')`;
		const disabled =
			await client`select * from platform.platform_user_disables`;
		expect(disabled).toHaveLength(1);
		expect(disabled[0]?.disabled_at).toBeTruthy();
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		expect(await history()).toEqual(upgradedHistory);
		expect(await client`select * from platform.platform_user_disables`).toEqual(
			disabled,
		);
	});

	it("preserves the exact historical LDAP disable authority, actor, data and executed history", async () => {
		// This portable case executes old26 itself. It does not claim the entire
		// historical 0-27 -> Task28 upgrade or replace that owner's runtime evidence.
		await client.begin(async (transaction) => {
			for (const statement of legacyAuthority.split(
				"--> statement-breakpoint",
			)) {
				await transaction.unsafe(statement);
			}
			await transaction`insert into platform_migrations.history (hash, created_at)
				values (${legacyHash}, ${legacyWhen})`;
		});
		await client`insert into platform.ldap_identity_ids (issuer, uid, user_id)
			values ('ldap://identity.test', 'alice', '11111111-1111-4111-8111-111111111111')`;
		await client`insert into platform.platform_user_disables (user_id, disabled_by, disabled_at)
			values ('user_alice', 'admin_original', '2026-09-01T12:34:56Z')`;
		const originalHistory = await history();
		const originalDisables =
			await client`select * from platform.platform_user_disables`;
		const originalIdentities =
			await client`select * from platform.ldap_identity_ids`;
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		const upgradedHistory = await history();
		expect(upgradedHistory).toHaveLength(
			originalHistory.length + appendedHistory.length,
		);
		expect(upgradedHistory.slice(0, originalHistory.length)).toEqual(
			originalHistory,
		);
		expect(
			upgradedHistory
				.slice(originalHistory.length)
				.map(({ hash, created_at }) => ({ hash, created_at })),
		).toEqual(appendedHistory);
		expect(await client`select * from platform.platform_user_disables`).toEqual(
			originalDisables,
		);
		expect(await client`select * from platform.ldap_identity_ids`).toEqual(
			originalIdentities,
		);
		await expect(
			client`insert into platform.platform_user_disables (user_id) values ('user_bob')`,
		).rejects.toThrow();
		await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
		expect(await history()).toEqual(upgradedHistory);
		expect(await client`select * from platform.platform_user_disables`).toEqual(
			originalDisables,
		);
	});

	it.each([
		{
			name: "incorrect user ID type",
			columns:
				"user_id varchar(256) primary key, disabled_at timestamptz not null",
			userId: "user_alice",
		},
		{
			name: "missing primary key",
			columns: "user_id text not null, disabled_at timestamptz not null",
			userId: "user_alice",
		},
		{
			name: "incorrect disable time type",
			columns: "user_id text primary key, disabled_at timestamp not null",
			userId: "user_alice",
		},
		{
			name: "nullable disable time",
			columns: "user_id text primary key, disabled_at timestamptz",
			userId: "user_alice",
		},
		{
			name: "empty principal data",
			columns: "user_id text primary key, disabled_at timestamptz not null",
			userId: "",
		},
	])(
		"rejects $name without changing history or existing authority data",
		async ({ columns, userId }) => {
			await client.unsafe(
				`create table platform.platform_user_disables (${columns})`,
			);
			await client`insert into platform.platform_user_disables (user_id, disabled_at)
			values (${userId}, '2026-09-01T12:34:56Z')`;
			const originalHistory = await history();
			const originalDisables =
				await client`select * from platform.platform_user_disables`;
			await expect(
				migratePlatformDatabase({ databaseUrl: database.databaseUrl }),
			).rejects.toThrow();
			expect(await history()).toEqual(originalHistory);
			expect(
				await client`select * from platform.platform_user_disables`,
			).toEqual(originalDisables);
		},
	);
});
