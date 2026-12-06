import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";

const configurationPath = "/app/deployment/configuration.mjs";
const templates = ["claude", "codex", "opencode", "pi"];
const id = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,159}$/u;
export const uid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const digest = /^[a-f0-9]{64}$/u;
export const sha256 = (data: string | Buffer) =>
	createHash("sha256").update(data).digest("hex");

export type Scope = {
	agentId: string;
	ownerId: string;
	templateId: string;
	configurationSha256: string;
};

export function validScope(scope: Scope) {
	return (
		scope &&
		[scope.agentId, scope.ownerId].every(
			(value) => typeof value === "string" && id.test(value),
		) &&
		templates.includes(scope.templateId) &&
		typeof scope.configurationSha256 === "string" &&
		digest.test(scope.configurationSha256)
	);
}

export const readerFailures = [
	"MANAGED_RUNTIME_SOURCE_MISMATCH",
	"MANAGED_RUNTIME_SCOPE_MISMATCH",
	"MANAGED_RUNTIME_SCOPE_CHANGED",
	"MANAGED_RUNTIME_STATE_UNAVAILABLE",
	"MANAGED_RUNTIME_LEDGER_INCOMPLETE",
	"MANAGED_RUNTIME_DATABASE_READ_FAILED",
] as const;
type ReaderFailure = (typeof readerFailures)[number];

class ReaderError extends Error {
	constructor(code: ReaderFailure) {
		super(code);
	}
}

type Sql = <Rows extends object[] = object[]>(
	query: TemplateStringsArray,
	...parameters: (string | number)[]
) => Promise<Rows>;
type Database = {
	begin<T>(mode: string, run: (sql: Sql) => Promise<T>): Promise<T>;
	end(options: { timeout: number }): Promise<void>;
};
type ScopeRow = {
	management: Management;
	ownerVersion: string;
	sampledAt: Date;
};
type Management = {
	status: string;
	availability: string | null;
	desiredState: string;
	revision: number;
	workloadRevision: number;
	fence: number;
};
type Instance = { uid: string; generation: number };
type Workload = {
	phase: string;
	revision: number;
	verifiedRevision: number | null;
	fence: number;
	instance: Instance | null;
	podUid: string | null;
};
type Registration = {
	schemaVersion: number;
	serviceId: string;
	deviceRef: string;
	runtimeRef: string;
	revision: number;
	fence: number;
	instance: Instance;
	podUid: string;
	rowVersion: string;
	sha256: string;
};
const channels = [
	"web",
	"api_user",
	"api_application",
	"wecom_legacy",
	"wecom_bot",
	"wecom_app",
	"eval",
	"unknown",
] as const;
type Channel = (typeof channels)[number];
type Counts = { waiting: number; active: number; unknown: number };
type LedgerRow = {
	kind: "execution" | "supplement";
	channel: Channel;
	status: string | null;
	count: number;
};
const rowLimit = 10_000;
const revision = (value: number) => Number.isSafeInteger(value) && value >= 0;
const instanceValid = (instance: Instance) =>
	instance && typeof instance.uid === "string" && uid.test(instance.uid) &&
	revision(instance.generation) && instance.generation > 0;
const timestamp = (value: string) =>
	typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) &&
	Number.isFinite(Date.parse(value));

type Snapshot = {
	sampledAt: string;
	scopeCheckedAt: string;
	management: Management;
	workload: Workload | null;
	registration: Registration | null;
	inFlight: {
		complete: boolean;
		executions: Record<Channel, Counts>;
		supplements: Record<Channel, Counts>;
	};
};

function projectInstance({ uid, generation }: Instance) {
	return { uid, generation };
}

export function projectSnapshot(snapshot: Snapshot, agentId: string): Snapshot {
	const { sampledAt, scopeCheckedAt, management, workload, registration, inFlight } = snapshot;
	const invalid = () => { throw new ReaderError("MANAGED_RUNTIME_STATE_UNAVAILABLE"); };
	const fields = [management.revision, management.workloadRevision, management.fence];
	if (
		!timestamp(sampledAt) || !timestamp(scopeCheckedAt) || scopeCheckedAt < sampledAt ||
		!["creating", "available", "stopped", "creation_failed", "disabled"].includes(management.status) ||
		!(management.availability === null || ["ready", "starting", "updating", "unavailable"].includes(management.availability)) ||
		!["running", "stopped"].includes(management.desiredState) || !fields.every(revision)
	) invalid();
	if (workload !== null && (
		!["preflight", "closing", "applying", "observing", "activating", "promoting", "ready", "rejected", "stopped", "cleaning", "failed"].includes(workload.phase) ||
		![workload.revision, workload.fence].every(revision) ||
		!(workload.verifiedRevision === null || revision(workload.verifiedRevision)) ||
		!(workload.instance === null || instanceValid(workload.instance)) ||
		!(workload.podUid === null || (typeof workload.podUid === "string" && uid.test(workload.podUid)))
	)) invalid();
	if (registration !== null && (
		registration.schemaVersion !== 1 || registration.serviceId !== "platform-managed" ||
		registration.deviceRef !== agentId || registration.runtimeRef !== agentId ||
		!workload || workload.phase !== "ready" || !instanceValid(registration.instance) ||
		registration.revision !== workload.revision || registration.revision !== workload.verifiedRevision ||
		registration.fence !== workload.fence || registration.instance.uid !== workload.instance?.uid ||
		registration.instance.generation !== workload.instance?.generation || registration.podUid !== workload.podUid ||
		typeof registration.podUid !== "string" || !uid.test(registration.podUid) ||
		typeof registration.rowVersion !== "string" || !/^\d{1,10}$/u.test(registration.rowVersion) ||
		typeof registration.sha256 !== "string" || !digest.test(registration.sha256)
	)) invalid();
	const projectCounts = (rows: Record<Channel, Counts>) =>
		Object.fromEntries(channels.map((channel) => {
			const { waiting, active, unknown } = rows[channel];
			if (![waiting, active, unknown].every(value => revision(value) && value <= rowLimit)) invalid();
			return [channel, { waiting, active, unknown }];
		})) as Record<Channel, Counts>;
	const executions = projectCounts(inFlight.executions);
	const supplements = projectCounts(inFlight.supplements);
	const complete = [...Object.values(executions), ...Object.values(supplements)].every(row => row.unknown === 0);
	if (complete !== inFlight.complete) invalid();
	return {
		sampledAt,
		scopeCheckedAt,
		management: {
			status: management.status, availability: management.availability,
			desiredState: management.desiredState, revision: management.revision,
			workloadRevision: management.workloadRevision, fence: management.fence,
		},
		workload: workload && {
			phase: workload.phase, revision: workload.revision,
			verifiedRevision: workload.verifiedRevision, fence: workload.fence,
			instance: workload.instance && projectInstance(workload.instance), podUid: workload.podUid,
		},
		registration: registration && {
			schemaVersion: registration.schemaVersion, serviceId: registration.serviceId,
			deviceRef: registration.deviceRef, runtimeRef: registration.runtimeRef,
			revision: registration.revision, fence: registration.fence,
			instance: projectInstance(registration.instance), podUid: registration.podUid,
			rowVersion: registration.rowVersion, sha256: registration.sha256,
		},
		inFlight: { complete, executions, supplements },
	};
}

const transactionMode = "isolation level repeatable read read only";

async function readScope(sql: Sql, scope: Scope) {
	const [row] = await sql<ScopeRow[]>`
		select jsonb_build_object(
			'status', a.status, 'availability', a.service_availability, 'desiredState', a.desired_state,
			'revision', a.management_revision, 'workloadRevision', a.workload_revision, 'fence', a.fence
		) as management, o.xmin::text as "ownerVersion", statement_timestamp() as "sampledAt"
		from platform.agents g
		join platform.agent_applications a on a.agent_id = g.id
		join platform.agent_owners o on o.agent_id = g.id and o.owner_id = ${scope.ownerId}
		join platform.agent_configuration_revisions c
			on c.agent_id = g.id and c.revision = g.current_configuration_revision
		where g.id = ${scope.agentId}
			and c.configuration #>> '{source,kind}' = 'standard'
			and c.configuration #>> '{source,templateId}' = ${scope.templateId}
			and not exists (select 1 from platform.agent_owners other
				where other.agent_id = g.id and other.owner_id <> o.owner_id)
			and not exists (select 1 from platform.agent_personal_runtime_bindings b
				where b.agent_id = g.id and b.target is not null)
			and not exists (select 1 from platform.runtime_target_registrations r
				where r.agent_id = g.id and r.source = 'personal')
		limit 1
	`;
	return row;
}

async function readInFlight(sql: Sql, agentId: string) {
	// All accepted turns land in conversation_executions. A durable supplement can
	// wait in outbox before it is delivered or atomically promoted to its own Execution.
	// A terminal Execution can still hold capacity until its old generation is isolated.
	const rows = await sql<LedgerRow[]>`
		with executions as (
			select 'execution' as kind, e.channel_id, e.principal_type,
				case when e.status::text is distinct from 'processing' and t.execution_id is not null
					then 'unknown' else e.status::text end as status
			from platform.conversation_executions e
			left join platform.conversation_generation_tombstones t
				on t.conversation_id = e.conversation_id and t.session_generation = e.session_generation
				and t.execution_id = e.execution_id and t.status is distinct from 'confirmed'
			where e.agent_id = ${agentId}
				and (t.execution_id is not null or e.status is null or e.status::text not in ('completed', 'failed', 'cancelled'))
			limit ${rowLimit + 1}
		), supplements as (
			select 'supplement' as kind, c.channel_id, c.principal_type, o.status::text
			from platform.conversations c
			join platform.outbox_items o on o.scope_type = 'conversation' and o.scope_id = c.id
				and o.operation = 'conversation.turn.supplement.v1'
			where c.agent_id = ${agentId} and (o.status is null or o.status::text not in ('succeeded', 'failed'))
			limit ${rowLimit + 1}
		)
		select kind, status,
			case
				when channel_id = 'web' and principal_type = 'user' then 'web'
				when channel_id in ('api', 'api:user') and principal_type = 'user' then 'api_user'
				when channel_id in ('api', 'api:application') and principal_type = 'application' then 'api_application'
				when channel_id = 'wecom' and principal_type = 'user' then 'wecom_legacy'
				when channel_id ~ '^wecom_bot:.+$' and principal_type = 'user' then 'wecom_bot'
				when channel_id ~ '^wecom_app:.+$' and principal_type = 'user' then 'wecom_app'
				when channel_id = 'eval' and principal_type in ('user', 'application') then 'eval'
				else 'unknown'
			end as channel, count(*)::int as count
		from (select * from executions union all select * from supplements) ledger
		group by kind, status, channel
	`;
	const emptyCounts = () => Object.fromEntries(
		channels.map(channel => [channel, { waiting: 0, active: 0, unknown: 0 }]),
	) as Record<Channel, Counts>;
	const executions = emptyCounts();
	const supplements = emptyCounts();
	const totals = { execution: 0, supplement: 0 };
	let complete = true;
	for (const { kind, channel, status, count } of rows) {
		totals[kind] += count;
		if (totals[kind] > rowLimit) throw new ReaderError("MANAGED_RUNTIME_LEDGER_INCOMPLETE");
		const counts = (kind === "execution" ? executions : supplements)[channel];
		if (channel === "unknown" || status === null) {
			counts.unknown += count;
			complete = false;
		} else if (kind === "execution") {
			if (status === "waiting") counts.waiting += count;
			else if (status === "submitted" || status === "processing") counts.active += count;
			else {
				counts.unknown += count;
				complete = false;
			}
		} else if (status === "pending" || status === "retry_scheduled") counts.waiting += count;
		else if (status === "processing") counts.active += count;
		else {
			counts.unknown += count;
			complete = false;
		}
	}
	return { complete, executions, supplements };
}

export async function readManagedRuntime(db: Pick<Database, "begin">, scope: Scope) {
	const snapshot = await db.begin(transactionMode, async (sql) => {
		const current = await readScope(sql, scope);
		if (!current) throw new ReaderError("MANAGED_RUNTIME_SCOPE_MISMATCH");
		const [workload] = await sql<{ facts: Workload; complete: boolean }[]>`
			select jsonb_build_object(
				'phase', state->'phase', 'revision', revision, 'verifiedRevision', state->'verifiedRevision',
				'fence', state->'fence', 'instance', state->'identity', 'podUid', registered_pod_uid
			) as facts, state ?& array['phase', 'verifiedRevision', 'fence', 'identity'] as complete
			from platform.workload_reconciliations where agent_id = ${scope.agentId}
		`;
		if (workload && !workload.complete) throw new ReaderError("MANAGED_RUNTIME_STATE_UNAVAILABLE");
		const [registration] = await sql<{ facts: Registration }[]>`
			select jsonb_build_object(
				'schemaVersion', registration->'schemaVersion', 'serviceId', registration->'serviceId',
				'deviceRef', registration->'deviceRef', 'runtimeRef', registration->'runtimeRef',
				'revision', registration->'revision', 'fence', registration->'fence',
				'instance', registration->'instance', 'podUid', registration->'podUid',
				'rowVersion', xmin::text, 'sha256', encode(sha256(convert_to(registration::text, 'UTF8')), 'hex')
			) as facts from platform.runtime_target_registrations where agent_id = ${scope.agentId} and source = 'managed'
		`;
		return {
			current,
			workload: workload?.facts ?? null,
			registration: registration?.facts ?? null,
			inFlight: await readInFlight(sql, scope.agentId),
		};
	});
	// Repeatable read deliberately hides changes after its snapshot. Verify scope in
	// a fresh, separately bounded read-only transaction before returning the receipt.
	const current = await db.begin(transactionMode, (sql) => readScope(sql, scope));
	if (!current || current.ownerVersion !== snapshot.current.ownerVersion)
		throw new ReaderError("MANAGED_RUNTIME_SCOPE_CHANGED");
	return projectSnapshot({
		sampledAt: snapshot.current.sampledAt.toISOString(),
		scopeCheckedAt: current.sampledAt.toISOString(),
		management: snapshot.current.management,
		workload: snapshot.workload,
		registration: snapshot.registration,
		inFlight: snapshot.inFlight,
	}, scope.agentId);
}

if (import.meta.main) {
	let db: Database | undefined;
	try {
		const scope = JSON.parse(readFileSync(0, "utf8")) as Scope;
		if (!validScope(scope) || process.env.PLATFORM_API_CONFIGURATION_MODULE !== `file://${configurationPath}` ||
			sha256(readFileSync(configurationPath)) !== scope.configurationSha256)
			throw new ReaderError("MANAGED_RUNTIME_SOURCE_MISMATCH");
		const require = createRequire(realpathSync("/app/node_modules/@agent-infra/platform-store/package.json"));
		if (!process.env.PLATFORM_DATABASE_URL) throw new Error();
		db = require("postgres")(process.env.PLATFORM_DATABASE_URL, {
			max: 1, connect_timeout: 5, idle_timeout: 2, onnotice: () => {},
			connection: {
				statement_timeout: "6s", lock_timeout: "2s", row_security: "off", search_path: "pg_catalog",
			},
		}) as Database;
		const snapshot = await readManagedRuntime(db, scope);
		await db.end({ timeout: 1 });
		db = undefined;
		process.stdout.write(JSON.stringify(snapshot));
	} catch (error) {
		process.stderr.write((error instanceof ReaderError ? error.message : "MANAGED_RUNTIME_DATABASE_READ_FAILED") + "\n");
		process.exitCode = 1;
	} finally {
		await db?.end({ timeout: 1 }).catch(() => {});
	}
}
