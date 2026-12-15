import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
	SessionRecoveryConversationAdmissionsV1,
	SessionRecoveryReserveWriterStateV1,
	WorkerNetworkMountV1,
} from "@agent-infra/platform-core";
import type postgres from "./observed-postgres.js";

export type SessionRecoveryWriterStateV1 = {
	accepting: boolean;
	continuing: boolean;
	conversationClaims?: string[] | null;
	conversationAdmissions?: SessionRecoveryConversationAdmissionsV1 | null;
	reserveState?: SessionRecoveryReserveWriterStateV1 | null;
	ordinaryRevision?: number | null;
};
type Writer = {
	podUid: string;
	configurationSha256: string;
} & (
	| {
			component: "platform-api";
			leaseOwner?: never;
			scopedConfigurationSha256?: never;
			ordinaryCapacitySha256?: never;
			readNetworkMount?: never;
			ordinaryNamespaceUid?: never;
			readOrdinaryRevision?: never;
	  }
	| {
			component: "platform-worker";
			leaseOwner: string;
			scopedConfigurationSha256?: string;
			ordinaryCapacitySha256?: string;
			readNetworkMount?: () => WorkerNetworkMountV1 | undefined;
			ordinaryNamespaceUid?: string;
			readOrdinaryRevision?: () => Promise<number | null>;
	  }
);

export type SessionRecoveryWriterObservationV1 =
	SessionRecoveryWriterStateV1 & {
		component: Writer["component"];
		podUid: string;
		processId: string;
		storeId: string;
		leaseOwner: string | null;
		configurationSha256: string;
		scopedConfigurationSha256: string | null;
		p1At: Date;
		p2At: Date;
	};

/** Stops waiting at the application boundary. The business pool still owns the native operation. */
export async function waitForRecoveryOperationV1<T>(
	work: PromiseLike<T>,
	signal: AbortSignal,
): Promise<T> {
	signal.throwIfAborted();
	let onAbort: (() => void) | undefined;
	try {
		const stopped = new Promise<never>((_, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		const result = await Promise.race([work, stopped]);
		signal.throwIfAborted();
		return result;
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

const processId = randomUUID();
const publicationIntervalMs = 1_000;
const publicationDeadlineMs = 1_500;
const observationLifetimeMs = 6_000;

/** Publish from the same native pool that owns the observed business writes. */
export function createSessionRecoveryWriterObserverV1(
	client: Pick<postgres.Sql, "begin">,
	writer: Writer,
	writerProcessId = processId,
) {
	const storeId = randomUUID();
	const stop = new AbortController();
	let publicationId = randomUUID();
	let confirmed = 0n;
	let publishing = false;
	return {
		publish(readState: () => SessionRecoveryWriterStateV1): Promise<void> {
			if (stop.signal.aborted) return Promise.reject(stop.signal.reason);
			if (publishing)
				return Promise.reject(
					new Error("RECOVERY_WRITER_PUBLICATION_IN_FLIGHT"),
				);
			publishing = true;
			const deadline = performance.now() + publicationDeadlineMs;
			const signal = AbortSignal.any([
				stop.signal,
				AbortSignal.timeout(publicationDeadlineMs),
			]);
			const requireCurrentAttempt = () => {
				signal.throwIfAborted();
				if (performance.now() >= deadline)
					throw new DOMException(
						"Publication deadline expired",
						"TimeoutError",
					);
			};
			const attempt = publicationId;
			const previous = confirmed;
			const sequence = previous + 1n;
			const previousSequence = previous.toString();
			let nativeSettled = false;
			let waitSettled = false;
			const release = () => {
				if (nativeSettled && waitSettled) publishing = false;
			};
			const native = client
				.begin(async (tx) => {
					requireCurrentAttempt();
					await tx`select set_config('statement_timeout', '1250ms', true),
					set_config('lock_timeout', '500ms', true)`;
					if (sequence % 16n === 1n) {
						requireCurrentAttempt();
						await tx`delete from platform.session_recovery_writer_observations
						where store_id in (select store_id from platform.session_recovery_writer_observations
							where store_id <> ${storeId} and expires_at <= clock_timestamp()
							order by expires_at limit 64 for update skip locked)`;
					}
					requireCurrentAttempt();
					const state = readState();
					const mount = writer.readNetworkMount?.();
					requireCurrentAttempt();
					const rows = await tx`
					with stamp as (select clock_timestamp() as at)
					insert into platform.session_recovery_writer_observations as prior
						(store_id, process_id, publication_id, pod_uid, component, lease_owner,
						 configuration_sha256, scoped_configuration_sha256, ordinary_capacity_sha256, ordinary_namespace_uid, ordinary_revision, accepting, continuing,
						 conversation_claims, conversation_admissions, reserve_state, worker_network_mount, sequence, last_at, expires_at)
					select ${storeId}, ${writerProcessId}, ${attempt}, ${writer.podUid}, ${writer.component},
						${writer.leaseOwner ?? null}, ${writer.configurationSha256}, ${writer.scopedConfigurationSha256 ?? null},
						${writer.ordinaryCapacitySha256 ?? null}, ${writer.ordinaryNamespaceUid ?? null}, ${state.ordinaryRevision ?? null},
						${state.accepting}, ${state.continuing}, ${state.conversationClaims ?? null}::text[],
						${state.conversationAdmissions ? tx.json(state.conversationAdmissions) : null}::jsonb,
						${state.reserveState ? tx.json(state.reserveState) : null}::jsonb, ${mount ? tx.json(mount) : null}::jsonb, ${sequence.toString()}::bigint, stamp.at,
						stamp.at + (${observationLifetimeMs}::integer * interval '1 millisecond')
					from stamp where ${previousSequence}::bigint = 0 or exists (
						select 1 from platform.session_recovery_writer_observations where store_id = ${storeId})
					on conflict (store_id) do update set
						publication_id = excluded.publication_id, sequence = excluded.sequence,
						accepting = excluded.accepting, continuing = excluded.continuing,
						ordinary_revision = excluded.ordinary_revision,
						conversation_claims = excluded.conversation_claims, conversation_admissions = excluded.conversation_admissions,
						reserve_state = excluded.reserve_state,
						worker_network_mount = excluded.worker_network_mount,
						worker_network_mount_previous_at = case when ${previousSequence}::bigint = 0 or prior.worker_network_mount is distinct from excluded.worker_network_mount then null else prior.last_at end,
						previous_at = case when ${previousSequence}::bigint = 0 then null else prior.last_at end,
						ordinary_previous_at = case when ${previousSequence}::bigint = 0 or prior.ordinary_revision is distinct from excluded.ordinary_revision then null else prior.last_at end,
						last_at = excluded.last_at, expires_at = excluded.expires_at
					where prior.process_id = excluded.process_id and prior.pod_uid = excluded.pod_uid
						and prior.component = excluded.component and prior.lease_owner is not distinct from excluded.lease_owner
						and prior.configuration_sha256 = excluded.configuration_sha256
						and prior.scoped_configuration_sha256 is not distinct from excluded.scoped_configuration_sha256
						and prior.ordinary_capacity_sha256 is not distinct from excluded.ordinary_capacity_sha256
						and prior.ordinary_namespace_uid is not distinct from excluded.ordinary_namespace_uid
						and (${previousSequence}::bigint = 0 or (prior.publication_id = excluded.publication_id
							and prior.sequence = ${previousSequence}::bigint and prior.last_at < excluded.last_at))
					returning store_id`;
					// postgres.js sends COMMIT after this callback returns successfully.
					requireCurrentAttempt();
					if (rows.length !== 1)
						throw new Error("RECOVERY_WRITER_PREDECESSOR_UNAVAILABLE");
				})
				.finally(() => {
					nativeSettled = true;
					release();
				});
			return waitForRecoveryOperationV1(native, signal)
				.then(() => {
					requireCurrentAttempt();
					confirmed = sequence;
				})
				.catch((error: unknown) => {
					// A late successful COMMIT cannot advance the in-process acknowledgement.
					confirmed = 0n;
					publicationId = randomUUID();
					throw error;
				})
				.finally(() => {
					waitSettled = true;
					release();
				});
		},
		close() {
			stop.abort();
			// Late native work is settled by the pool, and past observations expire.
		},
	};
}

/** Observation failures stay outside the lifetime of the actual business loop. */
export function startSessionRecoveryWriterObservationV1(
	client: postgres.Sql,
	writer: Writer,
	readState: () => SessionRecoveryWriterStateV1,
) {
	if (client.options.host.length !== 1) return async () => {};
	const stop = new AbortController();
	const observer = createSessionRecoveryWriterObserverV1(client, writer);
	let observation: { revision: number | null; started: number } | undefined;
	let reading = false;
	const readOrdinaryRevision = writer.readOrdinaryRevision;
	const task = (async () => {
		while (!stop.signal.aborted) {
			if (readOrdinaryRevision && !reading) {
				reading = true;
				const started = performance.now();
				void Promise.resolve()
					.then(readOrdinaryRevision)
					.then((revision) => {
						observation = { revision, started };
					})
					.catch(() => {
						observation = undefined;
					})
					.finally(() => {
						reading = false;
					});
			}
			try {
				await observer.publish(() => ({
					...readState(),
					ordinaryRevision:
						observation && performance.now() - observation.started < 1_500
							? observation.revision
							: null,
				}));
			} catch {
				// Publication uncertainty supplies no new evidence and changes no business state.
			}
			await delay(publicationIntervalMs, undefined, {
				signal: stop.signal,
				ref: false,
			});
		}
	})().catch(() => undefined);
	return async () => {
		stop.abort();
		observer.close();
		await task;
	};
}

export async function readSessionRecoveryWriterObservationsV1(
	sql: postgres.Sql | postgres.TransactionSql,
	podUids: readonly string[],
	cutoff: string,
	signal?: AbortSignal,
): Promise<SessionRecoveryWriterObservationV1[]> {
	if (!podUids.length) return [];
	const rows = sql<SessionRecoveryWriterObservationV1[]>`
		with current_writers as (
			select o.*, count(*) over (partition by o.pod_uid) as occupants
			from platform.session_recovery_writer_observations o
			where o.pod_uid = any(${podUids}::uuid[]) and o.last_at <= transaction_timestamp()
			and o.expires_at > transaction_timestamp()
		)
		select component, pod_uid as "podUid", process_id as "processId", store_id as "storeId",
			lease_owner as "leaseOwner", configuration_sha256 as "configurationSha256",
			scoped_configuration_sha256 as "scopedConfigurationSha256", accepting, continuing,
			conversation_claims as "conversationClaims", conversation_admissions as "conversationAdmissions",
			reserve_state as "reserveState",
			date_trunc('milliseconds', previous_at) as "p1At",
			date_trunc('milliseconds', last_at)
				+ (last_at > date_trunc('milliseconds', last_at))::int * interval '1 millisecond' as "p2At"
		from current_writers where occupants = 1 and sequence >= 2 and previous_at > (${cutoff}::text)::timestamptz
			and previous_at < last_at
			and previous_at > transaction_timestamp() - (${observationLifetimeMs}::integer * interval '1 millisecond')
		order by pod_uid, store_id`;
	return signal ? waitForRecoveryOperationV1(rows, signal) : rows;
}
