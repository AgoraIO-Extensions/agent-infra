import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { readManagedRuntime } from "../deploy/ack/managed-runtime-acceptance-reader.ts";

const require = createRequire(
	new URL("../packages/platform-store/package.json", import.meta.url),
);
const scope = {
	agentId: "agent_approved",
	ownerId: "owner_approved",
	templateId: "codex",
};
const instance = { uid: "00000000-0000-4000-8000-000000000001", generation: 5 };
const podUid = "00000000-0000-4000-8000-000000000002";
// biome-ignore lint/suspicious/noUndeclaredEnvVars: Direct node --test fixture outside Turbo.
const integration = process.env.MANAGED_RUNTIME_POSTGRES_INTEGRATION === "1";

async function fixture(t) {
	const { startPostgresTestDatabase, openPostgresTestClient } = await import(
		"../packages/platform-store/src/postgres-test.ts"
	);
	const database = await startPostgresTestDatabase("managed-runtime-readback");
	const admin = openPostgresTestClient(database, 1);
	const url = new URL(database.databaseUrl);
	url.username = "fixture_reader";
	url.password = "fixture-reader-password";
	const reader = require("postgres")(url.href, {
		max: 1,
		onnotice: () => {},
		connection: {
			statement_timeout: "6s",
			lock_timeout: "2s",
			row_security: "off",
		},
	});
	t.after(async () => {
		try {
			await Promise.all([
				admin.end({ timeout: 1 }),
				reader.end({ timeout: 1 }),
			]);
		} finally {
			await database.stop();
		}
	});
	// Keep only columns read by the production query. Text ledger statuses let
	// the fixture represent newer deployed states that this reader cannot identify.
	await admin.unsafe(`
		create schema platform;
		create role fixture_reader login password 'fixture-reader-password';
		create table platform.agents (id text primary key, current_configuration_revision bigint);
		create table platform.agent_applications (agent_id text primary key, status text,
			service_availability text, desired_state text, management_revision bigint,
			workload_revision bigint, fence bigint);
		create table platform.agent_owners (agent_id text, owner_id text, primary key(agent_id, owner_id));
		create table platform.agent_configuration_revisions (
			agent_id text, revision bigint, configuration jsonb, primary key(agent_id, revision));
		create table platform.agent_personal_runtime_bindings (agent_id text primary key, target jsonb);
		create table platform.workload_reconciliations (agent_id text primary key,
			revision bigint, state jsonb, registered_pod_uid text);
		create table platform.runtime_target_registrations (agent_id text, source text,
			registration jsonb, primary key (agent_id, source));
		create table platform.conversation_executions (agent_id text, actor_id text,
			channel_id text, principal_type text, status text, input text,
			execution_id text, conversation_id text, session_generation bigint);
		create table platform.conversation_generation_tombstones (execution_id text,
			conversation_id text, session_generation bigint, status text,
			primary key (conversation_id, session_generation));
		create table platform.conversations (id text primary key, agent_id text,
			channel_id text, principal_type text);
		create table platform.outbox_items (scope_type text, scope_id text, operation text, status text, payload jsonb);
		grant usage on schema platform to fixture_reader;
		grant select on all tables in schema platform to fixture_reader;
		insert into platform.agents values ('agent_approved', 3), ('agent_other', 3);
		insert into platform.agent_applications values ('agent_approved', 'available', 'ready', 'running', 25, 10, 7),
			('agent_other', 'available', 'ready', 'running', 25, 10, 7);
		insert into platform.agent_owners values ('agent_approved', 'owner_approved'), ('agent_other', 'owner_other');
		insert into platform.agent_configuration_revisions values
			('agent_approved', 3, '{"source":{"kind":"standard","templateId":"codex"},"secret":"credential-marker"}'),
			('agent_other', 3, '{"source":{"kind":"standard","templateId":"codex"}}');
		insert into platform.conversation_executions values
			('agent_approved', 'owner_approved', 'web', 'user', 'waiting', 'prompt-marker'),
			('agent_approved', 'another_user', 'web', 'user', 'processing', 'result-marker'),
			('agent_approved', 'task_user', 'api:user', 'user', 'submitted', ''),
			('agent_approved', 'task_app', 'api:application', 'application', 'waiting', ''),
			('agent_approved', 'legacy_task_app', 'api', 'application', 'processing', ''),
			('agent_approved', 'wecom_user', 'wecom_bot:binding', 'user', 'unknown', ''),
			('agent_approved', 'wecom_user', 'wecom_app:binding', 'user', 'completed', ''),
			('agent_approved', 'wecom_legacy', 'wecom', 'user', 'waiting', ''),
			('agent_approved', 'eval_app', 'eval', 'application', 'processing', ''),
			('agent_approved', 'eval_user', 'eval', 'user', 'waiting', ''),
			('agent_approved', 'other', 'api:user', 'user', 'future_state', ''),
			('agent_approved', 'opaque', 'future-channel-marker', 'user', 'submitted', ''),
			('agent_approved', 'any', 'web', 'user', 'failed', ''),
			('agent_approved', 'any', 'web', 'user', 'cancelled', ''),
			('agent_other', 'owner_approved', 'web', 'user', 'waiting', '');
		insert into platform.conversations values ('t', 'agent_approved', 'wecom_app:binding', 'user'),
			('other_t', 'agent_other', 'wecom_app:other', 'user');
		insert into platform.outbox_items values
			('conversation', 't', 'conversation.turn.supplement.v1', 'pending', '{"secret":"outbox-marker"}'),
			('conversation', 't', 'conversation.turn.supplement.v1', 'processing', '{}'),
			('conversation', 't', 'conversation.turn.supplement.v1', 'succeeded', '{}'),
			('conversation', 't', 'conversation.turn.submit.v1', 'pending', '{}'),
			('conversation', 'other_t', 'conversation.turn.supplement.v1', 'pending', '{}');
	`);
	await admin`insert into platform.workload_reconciliations values (
		${scope.agentId}, 10, ${admin.json({
			phase: "ready",
			verifiedRevision: 10,
			fence: 7,
			identity: { ...instance, credentials: "identity-marker" },
		})}, ${podUid}
	)`;
	await admin`insert into platform.runtime_target_registrations values (
		${scope.agentId}, 'managed', ${admin.json({
			schemaVersion: 1,
			serviceId: "platform-managed",
			deviceRef: scope.agentId,
			runtimeRef: scope.agentId,
			revision: 10,
			fence: 7,
			instance,
			podUid,
			credentials: "registration-marker",
		})}
	)`;
	return { admin, reader };
}

test("PostgreSQL snapshots bind scope and registration and cover every accepted Task ledger", {
	skip: !integration,
	timeout: 45_000,
}, async (t) => {
	const { admin, reader } = await fixture(t);
	let transactions = 0;
	const probedReader = {
		begin: (mode, query) =>
			reader.begin(mode, async (sql) => {
				transactions++;
				const [settings] = await sql`select
				current_setting('transaction_read_only') as readonly,
				current_setting('transaction_isolation') as isolation`;
				assert.deepEqual(settings, {
					readonly: "on",
					isolation: "repeatable read",
				});
				return query(sql);
			}),
	};
	const snapshot = await readManagedRuntime(probedReader, scope);
	assert.equal(transactions, 2);
	assert.equal(snapshot.management.revision, 25);
	assert.equal(snapshot.workload.revision, 10);
	assert.equal(snapshot.workload.fence, 7);
	assert.equal(snapshot.workload.podUid, podUid);
	assert.deepEqual(snapshot.workload.instance, instance);
	assert.equal(snapshot.registration.podUid, podUid);
	assert.equal(snapshot.registration.revision, 10);
	assert.match(snapshot.registration.rowVersion, /^\d+$/u);
	assert.match(snapshot.registration.sha256, /^[0-9a-f]{64}$/u);
	assert.equal(snapshot.inFlight.complete, false);
	assert.deepEqual(snapshot.inFlight.executions, {
		web: { waiting: 1, active: 1, unknown: 0 },
		api_user: { waiting: 0, active: 1, unknown: 1 },
		api_application: { waiting: 1, active: 1, unknown: 0 },
		wecom_legacy: { waiting: 1, active: 0, unknown: 0 },
		wecom_bot: { waiting: 0, active: 0, unknown: 1 },
		wecom_app: { waiting: 0, active: 0, unknown: 0 },
		eval: { waiting: 1, active: 1, unknown: 0 },
		unknown: { waiting: 0, active: 0, unknown: 1 },
	});
	assert.deepEqual(snapshot.inFlight.supplements.wecom_app, {
		waiting: 1,
		active: 1,
		unknown: 0,
	});
	assert.ok(!JSON.stringify(snapshot).includes("-marker"));

	await assert.rejects(
		readManagedRuntime(reader, { ...scope, ownerId: "owner_other" }),
		/SCOPE_MISMATCH/u,
	);
	await assert.rejects(
		readManagedRuntime(reader, { ...scope, agentId: "agent_other" }),
		/SCOPE_MISMATCH/u,
	);
	await admin`insert into platform.agent_owners values (${scope.agentId}, 'second_owner')`;
	await assert.rejects(readManagedRuntime(reader, scope), /SCOPE_MISMATCH/u);
	await admin`delete from platform.agent_owners where owner_id = 'second_owner'`;

	let scopeReads = 0;
	const ownershipChanges = {
		begin: async (mode, query) => {
			const result = await reader.begin(mode, query);
			if (++scopeReads === 1) {
				await admin`update platform.agent_owners set owner_id = 'owner_other' where agent_id = ${scope.agentId}`;
			}
			return result;
		},
	};
	await assert.rejects(
		readManagedRuntime(ownershipChanges, scope),
		/SCOPE_CHANGED/u,
	);
	await admin`update platform.agent_owners set owner_id = ${scope.ownerId} where agent_id = ${scope.agentId}`;

	await admin`delete from platform.runtime_target_registrations where agent_id = ${scope.agentId}`;
	await admin`delete from platform.conversation_executions where agent_id = ${scope.agentId}`;
	await admin`delete from platform.outbox_items where scope_id = 't'`;
	await admin`insert into platform.conversation_executions values
		(${scope.agentId}, 'wecom_user', 'wecom_app:binding', 'user', 'completed', '',
			'execution-with-pending-isolation', 't', 1),
		('agent_other', 'other_user', 'wecom_app:other', 'user', 'completed', '',
			'other-execution-with-pending-isolation', 'other_t', 1)`;
	await admin`insert into platform.outbox_items values
		('conversation', 't', 'conversation.turn.submit.v1', 'succeeded', '{}')`;
	await admin`insert into platform.conversation_generation_tombstones values
		('execution-with-pending-isolation', 't', 1, 'pending'),
		('other-execution-with-pending-isolation', 'other_t', 1, 'pending')`;
	const isolationPending = await readManagedRuntime(reader, scope);
	assert.equal(isolationPending.inFlight.complete, false);
	assert.deepEqual(isolationPending.inFlight.executions.wecom_app, {
		waiting: 0,
		active: 0,
		unknown: 1,
	});
	await admin`update platform.conversation_generation_tombstones set status = 'confirmed'
		where conversation_id = 't'`;
	const empty = await readManagedRuntime(reader, scope);
	assert.equal(empty.registration, null);
	assert.equal(empty.workload.podUid, podUid);
	assert.equal(empty.inFlight.complete, true);
	assert.deepEqual(empty.inFlight.executions.wecom_app, {
		waiting: 0,
		active: 0,
		unknown: 0,
	});

	await admin`revoke select on platform.conversation_executions from fixture_reader`;
	await assert.rejects(readManagedRuntime(reader, scope), { code: "42501" });
	await admin`grant select on platform.conversation_executions to fixture_reader`;
	await admin`alter table platform.conversation_executions drop column status`;
	await assert.rejects(readManagedRuntime(reader, scope), { code: "42703" });
});
