import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeAgentConfigurationRecordV3 } from "@agent-infra/platform-core";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";
import { expect, it, onTestFailed } from "vitest";
import { agentConfigurationConformanceRecordV1 } from "../../platform-core/src/agent-configuration.conformance.js";
import {
	decodeAgentConfigurationRecord,
	decodeVersionedAgentConfigurationRecord,
} from "./agent-configuration-record.js";
import { migratePlatformDatabase } from "./migrate.js";
import { configureStoreQueryObservability } from "./observed-postgres.js";
import { startPostgresTestDatabase } from "./postgres-test.js";

type Phase =
	| "prepare"
	| "migrate"
	| "readback"
	| "repeat"
	| "repeat-readback"
	| "rollback-readback"
	| "v3"
	| "cleanup";

function failureCategory(error?: unknown, state?: string) {
	if (error instanceof Error && error.name === "AssertionError")
		return "assertion";
	switch (error instanceof postgres.PostgresError ? error.code : state) {
		case "55P03":
			return "lock-unavailable";
		case "57014":
			return "query-canceled";
		case "25P03":
			return "idle-in-transaction-timeout";
		case "42P07":
			return "duplicate-table";
		case "23514":
			return "check-violation";
		default:
			return "unknown";
	}
}

function checkpointProgress(checkpoint: number) {
	const started = performance.now();
	let phase: Phase = "prepare";
	let phaseStart = started;
	let failedState: string | undefined;
	return {
		historyRows: 0,
		enter(next: Phase) {
			phase = next;
			phaseStart = performance.now();
			failedState = undefined;
		},
		diagnostic(error?: unknown) {
			const now = performance.now();
			const category = failureCategory(error, failedState);
			return `checkpoint=${checkpoint} phase=${phase} phaseMs=${Math.round(now - phaseStart)} totalMs=${Math.round(now - started)} historyRows=${this.historyRows} category=${category}`;
		},
		async migrate(databaseUrl: string) {
			// The public error is opaque. Only use failed query events from this migration attempt.
			configureStoreQueryObservability({
				observability: {
					record(event) {
						if (event.outcome === "failed") failedState = event.sqlState;
					},
				},
			});
			try {
				await migratePlatformDatabase({
					databaseUrl: `${databaseUrl}?client_min_messages=error`,
				});
			} finally {
				configureStoreQueryObservability(undefined);
			}
		},
	};
}

async function withDatabase(
	checkpointIndex: number,
	work: (
		sql: postgres.Sql,
		databaseUrl: string,
		progress: ReturnType<typeof checkpointProgress>,
	) => Promise<void>,
) {
	const progress = checkpointProgress(checkpointIndex);
	let client: postgres.Sql | undefined;
	let finished = false;
	const failures: string[] = [];
	const opening = startPostgresTestDatabase("configuration-v3-migration").catch(
		(error: unknown) => {
			failures.push(progress.diagnostic(error));
			return undefined;
		},
	);
	let closing: Promise<string[]> | undefined;
	async function closeResources() {
		const database = await opening;
		progress.enter("cleanup");
		const errors: string[] = [];
		try {
			// An unbounded end() would wait for the very query that timed out.
			await client?.end({ timeout: 0 });
		} catch (error) {
			errors.push(progress.diagnostic(error));
		}
		try {
			await database?.stop();
		} catch (error) {
			errors.push(progress.diagnostic(error));
		}
		return errors;
	}
	// The hook can race startup, active work or the test body's finally.
	const closeOnce = () => (closing ??= closeResources());
	onTestFailed(async () => {
		if (finished) return;
		console.error(...failures, progress.diagnostic());
		const errors = await closeOnce();
		if (errors.length) console.error(...errors);
	});
	try {
		const database = await opening;
		if (database && !closing) {
			client = postgres(database.databaseUrl, {
				max: 1,
				onnotice: () => undefined,
			});
			await work(client, database.databaseUrl, progress);
		}
	} catch (error) {
		failures.push(progress.diagnostic(error));
	} finally {
		failures.push(...(await closeOnce()));
		finished = true;
	}
	if (failures.length) throw new Error(failures.join("\n"));
}

it("keeps an unobserved failure unknown and never relays exception details", () => {
	const progress = checkpointProgress(35);
	progress.enter("migrate");
	const error = Object.assign(new Error("PRIVATE_MESSAGE"), { code: "55P03" });
	expect(progress.diagnostic(error)).toMatch(
		/^checkpoint=35 phase=migrate phaseMs=\d+ totalMs=\d+ historyRows=0 category=unknown$/,
	);
	expect(failureCategory(undefined, "OTHER")).toBe("unknown");
});

it.each([
	{ checkpointIndex: 30, scenario: "upgrade" },
	{ checkpointIndex: 35, scenario: "upgrade" },
	{ checkpointIndex: 39, scenario: "upgrade" },
	{ checkpointIndex: 35, scenario: "rollback" },
])(
	"checkpoint $checkpointIndex to V3 ($scenario) preserves historical configurations and Task rows",
	async ({ checkpointIndex, scenario }) => {
		await withDatabase(checkpointIndex, async (sql, url, progress) => {
			const migrationsFolder = resolve(
				import.meta.dirname,
				"../../../migrations/platform",
			);
			const migrations = readMigrationFiles({ migrationsFolder });
			const journal = JSON.parse(
				readFileSync(resolve(migrationsFolder, "meta/_journal.json"), "utf8"),
			) as {
				entries: { idx: number; when: number }[];
			};
			const checkpoint = journal.entries.find(
				({ idx }) => idx === checkpointIndex,
			)?.when;
			if (!checkpoint) throw new Error("Missing migration checkpoint");
			const prefix = migrations.filter(
				({ folderMillis }) => folderMillis <= checkpoint,
			);
			// Commit the real checkpoint before seeding fixtures and opening the migrator connection.
			await sql.begin(async (tx) => {
				await tx`create schema platform_migrations`;
				await tx`create table platform_migrations.history (id serial primary key, hash text not null, created_at bigint)`;
				for (const migration of prefix) {
					for (const statement of migration.sql)
						if (statement.trim()) await tx.unsafe(statement);
					await tx`insert into platform_migrations.history(hash,created_at) values(${migration.hash},${migration.folderMillis})`;
				}
			});
			await sql`insert into platform.agents(id,current_configuration_revision) values('agent_01',8)`;
			for (const [schemaVersion, revision] of [
				[1, 7],
				[2, 8],
			] as const) {
				const record = {
					...agentConfigurationConformanceRecordV1,
					schemaVersion,
					revision,
					...(schemaVersion === 1
						? {
								actions: [
									{
										providerId: "github",
										actionId: "issues.read",
										actionVersion: "v3",
									},
								],
								actionSetRevision: "legacy-policy",
							}
						: {}),
				};
				await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at) values('agent_01',${revision},'template_01',${sql.json(record as unknown as postgres.JSONValue)},now())`;
			}
			await sql`insert into platform.conversations(id,agent_id,actor_id,channel_id,status,session_generation,authorization_revision) values('conversation','agent_01','user','web','ready',1,'authorization')`;
			await sql`insert into platform.conversation_executions(execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at) values('execution','conversation','agent_01','user','web','turn','completed',1,'authorization','2026-01-01T00:00:00Z')`;
			const records = () =>
				sql`select configuration::text,revision,source_reference,created_at from platform.agent_configuration_revisions order by revision`;
			const tasks = () =>
				sql`select execution_id,conversation_id,agent_id,actor_id,channel_id,turn_id,status,session_generation,authorization_revision,created_at from platform.conversation_executions`;
			await sql`insert into platform.agent_applications(id,agent_id,applicant_id,name,description,status,management_revision,approval_revision,desired_state,workload_revision,fence,trace_id,request_id,submitted_at) values('legacy-application','agent_01','legacy-owner','Legacy Agent','Preserved approved Web Agent','stopped',2,1,'stopped',1,1,'legacy-trace','legacy-request','2026-01-01T00:00:00Z')`;
			await sql`insert into platform.agent_owners(agent_id,owner_id,created_at) values('agent_01','legacy-owner','2026-01-01T00:00:00Z')`;
			await sql`insert into platform.audit_events(id,agent_id,actor_type,actor_id,action,target_type,target_id,outcome,trace_id,request_id) values('legacy-audit','agent_01','user','legacy-owner','agent.application.approved','agent_application','legacy-application','succeeded','legacy-trace','legacy-request')`;
			const snapshot = async () => ({
				records: await records(),
				tasks: await tasks(),
				management: await sql`
					select id,agent_id,applicant_id,name,description,status,trace_id,request_id,
						submitted_at,management_revision,approval_revision,decision_reason,
						service_availability,desired_state,workload_revision,fence,failure_code
					from platform.agent_applications`,
				owners: await sql`select * from platform.agent_owners`,
				audit: await sql`select * from platform.audit_events`,
			});
			const before = await snapshot();
			expect(before.records).toHaveLength(2);
			expect(before.tasks).toHaveLength(1);
			expect(before.management).toHaveLength(1);
			expect(before.owners).toHaveLength(1);
			expect(before.audit).toHaveLength(1);
			const history = async () => {
				const rows =
					await sql`select * from platform_migrations.history order by id`;
				progress.historyRows = rows.length;
				return rows;
			};
			const historyBefore = await history();
			expect(historyBefore).toHaveLength(prefix.length);
			if (scenario === "rollback") {
				// Fail 0091 after the V3 constraint and the budgeted outbox index, without changing the journal.
				await sql`create table platform.connection_host_supplies (id integer)`;
				progress.enter("migrate");
				await expect(progress.migrate(url)).rejects.toThrow(
					/^Platform migration failed$/,
				);
				expect(progress.diagnostic()).toMatch(
					/phase=migrate .* category=duplicate-table$/,
				);
				progress.enter("rollback-readback");
				expect(await history()).toEqual(historyBefore);
				expect(await snapshot()).toEqual(before);
				expect(
					await sql`select to_regclass('platform.outbox_scope_operation_idx') as relation`,
				).toEqual([{ relation: null }]);
				await expect(
					sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at)
						select agent_id,9,source_reference,configuration || '{"schemaVersion":3,"revision":9}'::jsonb,now()
						from platform.agent_configuration_revisions where revision=8`,
				).rejects.toMatchObject({
					code: "23514",
					constraint_name: "agent_configuration_identity_matches",
				});
				return;
			}

			progress.enter("migrate");
			await progress.migrate(url);
			progress.enter("readback");
			const after = await snapshot();
			expect(after).toEqual(before);
			for (const record of after.records) {
				expect(
					decodeAgentConfigurationRecord(JSON.parse(record.configuration)),
				).toEqual({
					...agentConfigurationConformanceRecordV1,
					revision: Number(record.revision),
				});
			}
			expect(
				await sql`select to_regclass('platform.session_sandbox_allocations') as relation`,
			).toEqual([{ relation: "platform.session_sandbox_allocations" }]);
			const historyAfter = await history();
			expect(historyAfter.slice(0, historyBefore.length)).toEqual(
				historyBefore,
			);
			expect(
				historyAfter.map(({ hash, created_at }) => [hash, Number(created_at)]),
			).toEqual(
				migrations.map(({ hash, folderMillis }) => [hash, folderMillis]),
			);
			progress.enter("repeat");
			await progress.migrate(url);
			progress.enter("repeat-readback");
			expect(await history()).toEqual(historyAfter);
			expect(await snapshot()).toEqual(before);
			progress.enter("v3");
			const model = agentConfigurationConformanceRecordV1.modelConfiguration;
			if (!model) throw new Error("Missing model fixture");
			const current = {
				...agentConfigurationConformanceRecordV1,
				schemaVersion: 3,
				revision: 9,
				modelConfiguration: {
					...model,
					options: model.options.map(
						({ credential: _credential, ...option }) => option,
					),
				},
			};
			expect(decodeAgentConfigurationRecordV3(current)).toEqual(current);
			await sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at) values('agent_01',9,'template_01',${sql.json(current as unknown as postgres.JSONValue)},now())`;
			const persisted = (
				await sql`select configuration from platform.agent_configuration_revisions where agent_id='agent_01' and revision=9`
			)[0]?.configuration;
			expect(decodeVersionedAgentConfigurationRecord(persisted)).toEqual(
				current,
			);
			expect(() => decodeAgentConfigurationRecord(persisted)).toThrow();
			expect(JSON.stringify(persisted)).not.toContain("credential");
			const firstOption = current.modelConfiguration.options[0];
			if (!firstOption) throw Error("Missing model option");
			for (const field of ["credential", "keyReference"]) {
				const malformed = {
					...current,
					modelConfiguration: {
						...current.modelConfiguration,
						options: [{ ...firstOption, [field]: "forbidden" }],
					},
				};
				expect(() =>
					decodeVersionedAgentConfigurationRecord(malformed),
				).toThrow();
			}
			for (const invalid of [
				{ ...current, revision: 10, schemaVersion: 4 },
				{ ...current, revision: 10, agentId: "other-agent" },
				{ ...current, revision: 11 },
			]) {
				await expect(
					sql`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,configuration,created_at) values('agent_01',10,'template_01',${sql.json(invalid as unknown as postgres.JSONValue)},now())`,
				).rejects.toMatchObject({ code: "23514" });
			}
			expect((await records()).slice(0, 2)).toEqual(before.records);
		});
	},
	120_000,
);
