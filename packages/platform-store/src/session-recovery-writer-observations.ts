import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import postgres from "./observed-postgres.js";

type WriterState = { accepting: boolean; continuing: boolean };
type Writer = {
	podUid: string;
	configurationSha256: string;
} & (
	| {
			component: "platform-api";
			leaseOwner?: never;
			scopedConfigurationSha256?: never;
	  }
	| {
			component: "platform-worker";
			leaseOwner: string;
			scopedConfigurationSha256?: string;
	  }
);

export type SessionRecoveryWriterObservationV1 = WriterState & {
	component: Writer["component"];
	podUid: string;
	processId: string;
	connectionId: string;
	leaseOwner: string | null;
	configurationSha256: string;
	scopedConfigurationSha256: string | null;
	p1At: Date;
	p2At: Date;
};

const markerPrefix = "session-recovery:";
const publicationIntervalMs = 1_000;
const observationLifetimeMs = 6_000;

/** Use the actual business database. The dedicated single-slot client keeps its backend off ordinary pools. */
export function createSessionRecoveryWriterObserverV1(
	databaseUrl: string,
	writer: Writer,
	processId = randomUUID(),
) {
	const connectionId = randomUUID();
	const marker = `${markerPrefix}${connectionId}`;
	const client = postgres(databaseUrl, {
		max: 1,
		connect_timeout: 2,
		connection: { statement_timeout: 1_500, lock_timeout: 250 },
	});
	let session: postgres.ReservedSql | undefined;
	let publishing: Promise<void> | undefined;
	let closing: Promise<void> | undefined;
	let closed = false;
	let protocolPid: number | undefined;
	async function open() {
		const reserved = await client.reserve();
		session = reserved;
		const identity = await reserved<
			{ pid: number }[]
		>`select pg_backend_pid() as pid`;
		// BackendKeyData comes from this physical connection. A virtual cancel
		// PID from a transaction pool cannot identify a reserved PG backend.
		if (!identity[0] || identity.state.pid !== identity[0].pid)
			throw new Error("RECOVERY_WRITER_BACKEND_CHANGED");
		protocolPid = identity.state.pid;
		await reserved`select set_config('application_name', ${marker}, false)`;
		await reserved`delete from platform.session_recovery_writer_observations
			where connection_id in (
				select connection_id from platform.session_recovery_writer_observations
				where expires_at < clock_timestamp() order by expires_at limit 32
				for update skip locked
			)`;
		return reserved;
	}
	return {
		publish(state: WriterState) {
			if (publishing) return publishing;
			if (closed) return Promise.reject(new Error("RECOVERY_WRITER_CLOSED"));
			publishing = (async () => {
				const reserved = session ?? (await open());
				const result = await reserved`
					with stamp as materialized (select clock_timestamp() as at)
					insert into platform.session_recovery_writer_observations as prior
							(connection_id, process_id, pod_uid, component, lease_owner, configuration_sha256, scoped_configuration_sha256,
						backend_pid, backend_started_at, accepting, continuing, last_at, expires_at)
					select ${connectionId}, ${processId}, ${writer.podUid}, ${writer.component},
							${writer.leaseOwner ?? null}, ${writer.configurationSha256}, ${writer.scopedConfigurationSha256 ?? null}, backend.pid,
						backend.backend_start, ${state.accepting}, ${state.continuing}, stamp.at,
						stamp.at + (${observationLifetimeMs}::integer * interval '1 millisecond')
					from stamp join pg_catalog.pg_stat_activity backend on backend.pid = pg_backend_pid()
					where backend.pid = ${protocolPid ?? null}
						and backend.application_name = ${marker} and current_setting('application_name') = ${marker}
					on conflict (connection_id) do update set
						sequence = prior.sequence + 1,
						previous_at = prior.last_at, last_at = excluded.last_at, expires_at = excluded.expires_at,
						accepting = excluded.accepting, continuing = excluded.continuing
					where prior.backend_pid = excluded.backend_pid and prior.backend_started_at = excluded.backend_started_at
						and prior.last_at < excluded.last_at
					returning connection_id`;
				if (result.length !== 1 || result.state.pid !== protocolPid)
					throw new Error("RECOVERY_WRITER_BACKEND_CHANGED");
			})().finally(() => {
				publishing = undefined;
			});
			return publishing;
		},
		close() {
			closed = true;
			closing ??= (async () => {
				await publishing?.catch(() => undefined);
				if (session) {
					await session`delete from platform.session_recovery_writer_observations
						where connection_id = ${connectionId} and backend_pid = pg_backend_pid()
						and current_setting('application_name') = ${marker}`.catch(
						() => undefined,
					);
				}
				await client.end({ timeout: 1 });
			})();
			return closing;
		},
	};
}

/** Observation failures stay outside the lifetime of the actual business loop. */
export function startSessionRecoveryWriterObservationV1(
	databaseUrl: string,
	writer: Writer,
	readState: () => WriterState,
) {
	const stop = new AbortController();
	const processId = randomUUID();
	const task = (async () => {
		while (!stop.signal.aborted) {
			let observer:
				| ReturnType<typeof createSessionRecoveryWriterObserverV1>
				| undefined;
			try {
				observer = createSessionRecoveryWriterObserverV1(
					databaseUrl,
					writer,
					processId,
				);
				while (!stop.signal.aborted) {
					await observer.publish(readState());
					await delay(publicationIntervalMs, undefined, {
						signal: stop.signal,
						ref: false,
					});
				}
			} catch {
				// A failed observation must neither stop a writer nor publish assertion errors.
			} finally {
				await observer?.close().catch(() => undefined);
			}
			await delay(publicationIntervalMs, undefined, {
				signal: stop.signal,
				ref: false,
			}).catch(() => undefined);
		}
	})();
	return async () => {
		stop.abort();
		await task;
	};
}

export async function readSessionRecoveryWriterObservationsV1(
	sql: postgres.Sql | postgres.TransactionSql,
	podUids: readonly string[],
	cutoff: string,
): Promise<SessionRecoveryWriterObservationV1[]> {
	if (!podUids.length) return [];
	return sql<SessionRecoveryWriterObservationV1[]>`
		with current_writers as (
			select o.*, count(*) over (partition by o.pod_uid) as occupants
			from platform.session_recovery_writer_observations o
			join pg_catalog.pg_stat_activity backend on backend.pid = o.backend_pid
				and backend.backend_start = o.backend_started_at
				and backend.application_name = ${markerPrefix} || o.connection_id::text
				and backend.datname = current_database() and backend.usesysid = current_user::regrole::oid
			where o.pod_uid = any(${podUids}::uuid[]) and o.last_at <= transaction_timestamp()
				and o.expires_at > transaction_timestamp()
		)
		select component, pod_uid as "podUid", process_id as "processId", connection_id as "connectionId",
			lease_owner as "leaseOwner", configuration_sha256 as "configurationSha256",
			scoped_configuration_sha256 as "scopedConfigurationSha256", accepting, continuing,
			date_trunc('milliseconds', previous_at) as "p1At",
			date_trunc('milliseconds', last_at)
				+ (last_at > date_trunc('milliseconds', last_at))::int * interval '1 millisecond' as "p2At"
		from current_writers where occupants = 1 and sequence >= 2 and previous_at > (${cutoff}::text)::timestamptz
			and previous_at < last_at
			and previous_at > transaction_timestamp() - (${observationLifetimeMs}::integer * interval '1 millisecond')
		order by pod_uid, connection_id`;
}
