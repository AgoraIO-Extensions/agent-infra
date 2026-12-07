import { randomUUID } from "node:crypto";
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
}, 30_000);
afterAll(async () => {
	await Promise.all([sql.end(), ordinary.end()]);
	await database.stop();
});

it("uses two acknowledged publications before the snapshot and drops a replaced holder", async () => {
	const podUid = randomUUID();
	const configurationSha256 = "1".repeat(64);
	const recorder = (leaseOwner: string) =>
		createSessionRecoveryWriterObserverV1(ordinaryUrl.toString(), {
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
	const observer = createSessionRecoveryWriterObserverV1(
		ordinaryUrl.toString(),
		{
			component: "platform-api",
			podUid,
			configurationSha256: "2".repeat(64),
		},
	);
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
