import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migratePlatformDatabase } from "./migrate.js";
import { startPostgresTestDatabase } from "./postgres-test.js";
import {
	createSessionRecoveryWriterObserverV1,
	readSessionRecoveryWriterObservationsV1,
} from "./session-recovery-writer-observations.js";

const database = await startPostgresTestDatabase(
	"recovery-writer-observations",
);
const sql = postgres(database.databaseUrl);
const ordinaryUrl = new URL(database.databaseUrl);
ordinaryUrl.username = "recovery_observer";
ordinaryUrl.password = "local-recovery-test";
const ordinary = postgres(ordinaryUrl.toString());

beforeAll(async () => {
	await migratePlatformDatabase(database);
	await sql`create role recovery_observer login password 'local-recovery-test'`;
	await sql`grant usage on schema platform to recovery_observer`;
	await sql`grant select, insert, update, delete on platform.session_recovery_writer_observations to recovery_observer`;
}, 120_000);

it.each(["initial query timeout", "marker restoration failure"] as const)(
	"returns business pool capacity after %s",
	async (failure) => {
		const pool = postgres(ordinaryUrl.toString(), { max: 2 });
		const observed = new Proxy(pool, {
			get(target, property, receiver) {
				if (property !== "reserve")
					return Reflect.get(target, property, receiver);
				return async () => {
					const session = await pool.reserve();
					if (failure === "initial query timeout") {
						void session`select pg_sleep(2)`.execute().catch(() => {});
						return session;
					}
					return new Proxy(session, {
						apply(target, receiver, args) {
							const [source] = args;
							if (
								Array.isArray(source) &&
								source
									.join("")
									.includes("select set_config('application_name'") &&
								source
									.join("")
									.includes("and current_setting('application_name')")
							)
								return session`select 1 / 0`;
							return Reflect.apply(target, receiver, args);
						},
					});
				};
			},
		});
		const observer = createSessionRecoveryWriterObserverV1(observed, {
			component: "platform-api",
			podUid: randomUUID(),
			configurationSha256: "4".repeat(64),
		});
		const release = Promise.withResolvers<void>();
		let first: Promise<unknown> | undefined;
		try {
			const publication = observer.publish({
				accepting: true,
				continuing: false,
			});
			if (failure === "initial query timeout")
				await expect(publication).rejects.toHaveProperty(
					"name",
					"TimeoutError",
				);
			else await publication;
			await observer.close();
			const firstStarted = Promise.withResolvers<void>();
			first = pool.begin(async (tx) => {
				await tx`select 1`;
				firstStarted.resolve();
				await release.promise;
			});
			await firstStarted.promise;
			const second = pool`select 1`.then(() => true);
			expect(await Promise.race([second, delay(1_500, false)])).toBe(true);
			release.resolve();
			await first;
			const shutdown = pool.end().then(() => true);
			expect(await Promise.race([shutdown, delay(1_500, false)])).toBe(true);
		} finally {
			release.resolve();
			await first?.catch(() => {});
			await observer.close().catch(() => {});
			await pool.end({ timeout: 1 });
		}
	},
	15_000,
);

it("drops a disconnected witness without releasing the replacement business reservation", async () => {
	const pool = postgres(ordinaryUrl.toString(), { max: 1 });
	const podUid = randomUUID();
	const observer = createSessionRecoveryWriterObserverV1(pool, {
		component: "platform-api",
		podUid,
		configurationSha256: "3".repeat(64),
	});
	const [clock] = await ordinary<
		{ cutoff: string }[]
	>`select clock_timestamp()::text as cutoff`;
	if (!clock) throw new Error("Missing database clock");
	try {
		const state = { accepting: true, continuing: false };
		await observer.publish(state);
		await observer.publish(state);
		const [old] = await ordinary<
			{ backend_pid: number }[]
		>`select backend_pid from platform.session_recovery_writer_observations where pod_uid = ${podUid}`;
		if (!old) throw new Error("Missing writer witness");
		await sql`select pg_terminate_backend(${old.backend_pid}, 2000)`;
		const business = await pool.reserve();
		try {
			const [next] = await business<
				{ pid: number }[]
			>`select pg_backend_pid() as pid`;
			expect(next?.pid).not.toBe(old.backend_pid);
			expect(
				await readSessionRecoveryWriterObservationsV1(
					ordinary,
					[podUid],
					clock.cutoff,
				),
			).toEqual([]);
			await observer.close();
			const other = pool`select 1`.then(() => "released");
			expect(await Promise.race([other, delay(150, "still reserved")])).toBe(
				"still reserved",
			);
		} finally {
			business.release();
		}
	} finally {
		await observer.close();
		await pool.end({ timeout: 1 });
	}
}, 15_000);
afterAll(async () => {
	await Promise.all([sql.end(), ordinary.end()]);
	await database.stop();
});

it("uses two acknowledged publications before the snapshot and drops a replaced holder", async () => {
	const podUid = randomUUID();
	const configurationSha256 = "1".repeat(64);
	const recorder = (leaseOwner: string) =>
		createSessionRecoveryWriterObserverV1(ordinary, {
			component: "platform-worker",
			podUid,
			configurationSha256,
			leaseOwner,
		});
	const original = recorder(randomUUID());
	const replacement = recorder(randomUUID());
	const running = { accepting: true, continuing: true };
	const [clock] = await ordinary<
		{ cutoff: string }[]
	>`select clock_timestamp()::text as cutoff`;
	if (!clock) throw new Error("Missing database clock");
	const read = () =>
		ordinary.begin("isolation level repeatable read read only", (tx) =>
			readSessionRecoveryWriterObservationsV1(tx, [podUid], clock.cutoff),
		);
	try {
		await original.publish(running);
		expect(await read()).toEqual([]);
		await original.publish(running);
		const [first] = await read();
		expect(first).toMatchObject({ podUid, configurationSha256, ...running });
		await ordinary`update platform.session_recovery_writer_observations
			set backend_started_at = backend_started_at + interval '1 microsecond'
			where connection_id = ${first!.connectionId}`;
		expect(await read()).toEqual([]);
		await ordinary`update platform.session_recovery_writer_observations
			set backend_started_at = backend_started_at - interval '1 microsecond'
			where connection_id = ${first!.connectionId}`;
		const [later] = await ordinary<
			{ cutoff: string }[]
		>`select clock_timestamp()::text as cutoff`;
		expect(
			await readSessionRecoveryWriterObservationsV1(
				ordinary,
				[podUid],
				later!.cutoff,
			),
		).toEqual([]);
		await replacement.publish(running);
		expect(await read()).toEqual([]);
		await replacement.publish(running);
		expect(await read()).toEqual([]);
		await original.close();
		const witnesses = await read();
		expect(witnesses).toHaveLength(1);
		expect(witnesses[0]?.leaseOwner).not.toBe(first?.leaseOwner);
	} finally {
		await Promise.all([original.close(), replacement.close()]);
	}
}, 30_000);

it("checks a live backend only in the actual business database, even when a second installation has the same name", async () => {
	const second = await startPostgresTestDatabase("same-name-recovery-database");
	const secondClient = postgres(second.databaseUrl);
	const podUid = randomUUID();
	const observer = createSessionRecoveryWriterObserverV1(ordinary, {
		component: "platform-api",
		podUid,
		configurationSha256: "2".repeat(64),
	});
	try {
		await migratePlatformDatabase(second);
		const [clock] = await ordinary<
			{ cutoff: string }[]
		>`select clock_timestamp()::text as cutoff`;
		await observer.publish({ accepting: true, continuing: true });
		await observer.publish({ accepting: true, continuing: true });
		expect(new URL(second.databaseUrl).pathname).toBe(ordinaryUrl.pathname);
		expect(
			await readSessionRecoveryWriterObservationsV1(
				ordinary,
				[podUid],
				clock!.cutoff,
			),
		).toHaveLength(1);
		expect(
			await readSessionRecoveryWriterObservationsV1(
				secondClient,
				[podUid],
				clock!.cutoff,
			),
		).toEqual([]);
	} finally {
		await Promise.all([observer.close(), secondClient.end()]);
		await second.stop();
	}
}, 30_000);
