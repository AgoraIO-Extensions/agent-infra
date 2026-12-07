import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { SessionRecoveryInstallationV1 } from "@agent-infra/contracts/pilot";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migratePlatformDatabase } from "./migrate.js";
import { startPostgresTestDatabase } from "./postgres-test.js";
import { createPostgresSessionComputeRecoveryReaderV1 } from "./session-compute-recovery.js";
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
const running = () => ({ accepting: true, continuing: false });
const writer = (podUid = randomUUID()) => ({
	component: "platform-api" as const,
	podUid,
	configurationSha256: "4".repeat(64),
});
const dbTime = async (pool = ordinary) => {
	const [clock] = await pool<
		{ at: string }[]
	>`select clock_timestamp()::text as at`;
	if (!clock) throw new Error("Missing database clock");
	return clock.at;
};

beforeAll(async () => {
	await migratePlatformDatabase(database);
	await sql`create role recovery_observer login password 'local-recovery-test'`;
	await sql`grant usage on schema platform to recovery_observer`;
	await sql`grant select, insert, update, delete on platform.session_recovery_writer_observations to recovery_observer`;
}, 120_000);

afterAll(async () => {
	await Promise.all([sql.end(), ordinary.end()]);
	await database.stop();
});

it.each(["deadline", "shutdown"] as const)(
	"leaves ordinary SQL intact and does not sample or pile up delayed work after %s",
	async (reason) => {
		const pool = postgres(ordinaryUrl.toString(), { max: 1 });
		const identity = writer();
		const observer = createSessionRecoveryWriterObserverV1(pool, identity);
		const cutoff = await dbTime();
		const connected = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const blocker = pool.begin(async (tx) => {
			await tx`select 1`;
			connected.resolve();
			await release.promise;
		});
		await connected.promise;
		const business = pool<
			{ value: number }[]
		>`select 42::integer as value`.execute();
		const readState = vi.fn(running);
		const publication = observer.publish(readState);
		try {
			if (reason === "shutdown") observer.close();
			await expect(publication).rejects.toHaveProperty(
				"name",
				reason === "shutdown" ? "AbortError" : "TimeoutError",
			);
			if (reason === "deadline") {
				await expect(observer.publish(readState)).rejects.toThrow(
					"RECOVERY_WRITER_PUBLICATION_IN_FLIGHT",
				);
				observer.close();
			}
			expect(readState).not.toHaveBeenCalled();
			release.resolve();
			await expect(business).resolves.toEqual([{ value: 42 }]);
			await pool.begin(async (tx) => {
				await tx`select 1`;
			});
			expect(readState).not.toHaveBeenCalled();
			expect(
				await readSessionRecoveryWriterObservationsV1(
					ordinary,
					[identity.podUid],
					cutoff,
				),
			).toEqual([]);
			expect(
				await ordinary`select store_id from platform.session_recovery_writer_observations where pod_uid = ${identity.podUid}`,
			).toHaveLength(0);
		} finally {
			observer.close();
			release.resolve();
			await Promise.allSettled([blocker, business, publication]);
			await pool.end({ timeout: 1 });
		}
	},
	20_000,
);

it("samples the current Store state after successfully obtaining its queued transaction", async () => {
	const pool = postgres(ordinaryUrl.toString(), { max: 1 });
	const identity = writer();
	const observer = createSessionRecoveryWriterObserverV1(pool, identity);
	const cutoff = await dbTime();
	const connected = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let accepting = true;
	const readState = vi.fn(() => ({ accepting, continuing: true }));
	try {
		await observer.publish(readState);
		const business = pool.begin(async (tx) => {
			await tx`select 1`;
			connected.resolve();
			await release.promise;
		});
		await connected.promise;
		const pending = observer.publish(readState);
		expect(readState).toHaveBeenCalledTimes(1);
		accepting = false;
		release.resolve();
		await Promise.all([business, pending]);
		expect(readState).toHaveBeenCalledTimes(2);
		expect(
			await readSessionRecoveryWriterObservationsV1(
				ordinary,
				[identity.podUid],
				cutoff,
			),
		).toMatchObject([
			{ accepting: false, continuing: true, podUid: identity.podUid },
		]);
	} finally {
		release.resolve();
		observer.close();
		await pool.end({ timeout: 1 });
	}
});

it("does not turn a committed but unacknowledged P1 into a fresh pair", async () => {
	const nativeCommitted = Promise.withResolvers<void>();
	const loseAck = Promise.withResolvers<void>();
	const identity = writer();
	const cutoff = await dbTime();
	let calls = 0;
	const observer = createSessionRecoveryWriterObserverV1(
		{
			// Observe real commits while independently controlling delivery of the first acknowledgement.
			begin: new Proxy(ordinary.begin, {
				async apply(target, receiver, args) {
					const testAck = calls++ === 0;
					const result = await Reflect.apply(target, receiver, args);
					if (testAck) {
						nativeCommitted.resolve();
						await loseAck.promise;
						throw new Error("Controlled loss of COMMIT acknowledgement");
					}
					return result;
				},
			}),
		},
		identity,
	);
	const read = () =>
		readSessionRecoveryWriterObservationsV1(
			ordinary,
			[identity.podUid],
			cutoff,
		);
	const prior = () => ordinary<{ publication_id: string; sequence: string }[]>`
		select publication_id, sequence::text from platform.session_recovery_writer_observations where pod_uid = ${identity.podUid}`;
	const unconfirmed = observer.publish(running);
	try {
		void unconfirmed.catch(() => {});
		await nativeCommitted.promise;
		const [first] = await prior();
		expect(first?.sequence).toBe("1");
		await expect(unconfirmed).rejects.toHaveProperty("name", "TimeoutError");
		await expect(observer.publish(running)).rejects.toThrow(
			"RECOVERY_WRITER_PUBLICATION_IN_FLIGHT",
		);
		expect(calls).toBe(1);
		loseAck.resolve();
		await vi.waitFor(() => observer.publish(running));
		const [again] = await prior();
		expect(again?.sequence).toBe("1");
		expect(again?.publication_id).not.toBe(first?.publication_id);
		expect(await read()).toEqual([]);
		await observer.publish(running);
		expect(await read()).toHaveLength(1);
	} finally {
		loseAck.resolve();
		observer.close();
		await unconfirmed.catch(() => {});
	}
}, 15_000);

it.each(["deadline", "shutdown"] as const)(
	"rolls back P2 when its SQL response reaches the publisher after %s",
	async (reason) => {
		const executed = Promise.withResolvers<void>();
		const deliver = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		const identity = writer();
		const cutoff = await dbTime();
		let calls = 0;
		const observer = createSessionRecoveryWriterObserverV1(
			{
				begin: new Proxy(ordinary.begin, {
					async apply(target, receiver, [callback]) {
						if (++calls !== 2)
							return Reflect.apply(target, receiver, [callback]);
						try {
							return await ordinary.begin((tx) =>
								callback(
									new Proxy(tx, {
										apply(query, context, args) {
											const result = Reflect.apply(query, context, args);
											if (!args[0][0].includes("with stamp as")) return result;
											return Promise.resolve(result).then(async (rows) => {
												executed.resolve();
												await deliver.promise;
												return rows;
											});
										},
									}),
								),
							);
						} finally {
							settled.resolve();
						}
					},
				}),
			},
			identity,
		);
		await observer.publish(running);
		const pending = observer.publish(running);
		try {
			await executed.promise;
			if (reason === "shutdown") observer.close();
			await expect(pending).rejects.toHaveProperty(
				"name",
				reason === "shutdown" ? "AbortError" : "TimeoutError",
			);
			deliver.resolve();
			await settled.promise;
			expect(
				await readSessionRecoveryWriterObservationsV1(
					ordinary,
					[identity.podUid],
					cutoff,
				),
			).toEqual([]);
			const [row] = await ordinary<{ sequence: string }[]>`
				select sequence::text from platform.session_recovery_writer_observations
				where pod_uid = ${identity.podUid}`;
			expect(row?.sequence).toBe("1");
		} finally {
			observer.close();
			deliver.resolve();
			await pending.catch(() => {});
		}
	},
	10_000,
);

it("keeps an acknowledged P2 as an interval after process loss and stops relying on it once the exit is known", async () => {
	const identity = writer();
	const publish = `
		import postgres from "postgres";
		import { createSessionRecoveryWriterObserverV1 } from ${JSON.stringify(new URL("./session-recovery-writer-observations.ts", import.meta.url).href)};
		const sql = postgres(process.env.TEST_RECOVERY_DATABASE);
		const observer = createSessionRecoveryWriterObserverV1(sql, ${JSON.stringify(identity)});
		process.once("message", async () => {
			await observer.publish(() => ({ accepting: true, continuing: false }));
			await observer.publish(() => ({ accepting: true, continuing: false }));
			process.send("committed");
		});
		process.send("ready");
	`;
	const child = spawn(
		process.execPath,
		["--input-type=module", "--eval", publish],
		{
			env: { ...process.env, TEST_RECOVERY_DATABASE: ordinaryUrl.toString() },
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		},
	);
	const exited = once(child, "exit");
	const initialPoll = Promise.withResolvers<void>();
	const finalRead = Promise.withResolvers<void>();
	const openSnapshot = Promise.withResolvers<void>();
	const client = new Proxy(sql, {
		get(target, key, receiver) {
			if (key !== "begin") return Reflect.get(target, key, receiver);
			return new Proxy(target.begin, {
				async apply(begin, context, args) {
					if (args[0] === "read only") initialPoll.resolve();
					if (args[0] === "isolation level repeatable read read only") {
						finalRead.resolve();
						await openSnapshot.promise;
					}
					return Reflect.apply(begin, context, args);
				},
			});
		},
	});
	const binding = {
		compute: "eci" as const,
		sourceSha: "b".repeat(40),
		resourceConfigurationHash: "a".repeat(64),
		imageDigest: `sha256:${"c".repeat(64)}`,
	};
	const installation: SessionRecoveryInstallationV1 = {
		configurationSha256: "d".repeat(64),
		observedAt: new Date().toISOString(),
		deploymentIdentity:
			"system:serviceaccount:agent-infra-deployer:production-deployer",
		clusterUid: randomUUID(),
		namespaceUid: randomUUID(),
		deployed: {
			revision: 1,
			sourceSha: binding.sourceSha,
			receiptSha256: "b".repeat(64),
		},
		historyComplete: true,
		history: [],
		scopes: [],
	};
	const pod = { ...identity, sha256: "c".repeat(64), admissions: [] };
	const read = (
		reader: ReturnType<typeof createPostgresSessionComputeRecoveryReaderV1>,
	) =>
		reader.read([binding], installation, {
			pods: [pod],
			future: [pod],
			fenced: [binding],
		});
	let pending: ReturnType<typeof read> | undefined;
	try {
		const [ready] = await once(child, "message", {
			signal: AbortSignal.timeout(3_000),
		});
		expect(ready).toBe("ready");
		pending = read(createPostgresSessionComputeRecoveryReaderV1(client));
		void pending.catch(() => {});
		await initialPoll.promise;
		const published = once(child, "message", {
			signal: AbortSignal.timeout(3_000),
		});
		child.send("publish");
		const [committed] = await published;
		expect(committed).toBe("committed");
		await finalRead.promise;
		expect(child.kill("SIGKILL")).toBe(true);
		expect(await exited).toEqual([null, "SIGKILL"]);
		openSnapshot.resolve();
		const bounded = await pending;
		expect(bounded.bindings[0]).toMatchObject({
			allocation: "absent",
			writer: "absent",
		});
		expect(bounded.writerObservedFrom).toBeDefined();
		expect(bounded.writerObservedThrough).toBeDefined();
		expect(Date.parse(bounded.writerObservedFrom ?? "")).toBeLessThan(
			Date.parse(bounded.writerObservedThrough ?? ""),
		);
		expect(Date.parse(bounded.writerObservedThrough ?? "")).toBeLessThanOrEqual(
			Date.parse(bounded.observedAt),
		);

		const reader = createPostgresSessionComputeRecoveryReaderV1(sql);
		// The protected reader excludes the known exited Pod and has no full fence.
		const knownExit = await reader.read([binding], installation, {
			pods: [],
			future: [pod],
			fenced: [],
		});
		expect(knownExit).not.toHaveProperty("writerObservedFrom");
		expect(knownExit.bindings[0]).toMatchObject({
			allocation: "absent",
			writer: "unknown",
		});
		const later = await read(reader);
		expect(later).not.toHaveProperty("writerObservedFrom");
		expect(later.bindings[0]).toMatchObject({
			allocation: "absent",
			writer: "unknown",
		});
	} finally {
		openSnapshot.resolve();
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await Promise.allSettled([exited, pending]);
	}
}, 15_000);

it("requires two strictly newer publications from one Store and rejects competing holders", async () => {
	const podUid = randomUUID();
	const configurationSha256 = "1".repeat(64);
	const recorder = (leaseOwner: string) =>
		createSessionRecoveryWriterObserverV1(
			ordinary,
			{
				component: "platform-worker",
				podUid,
				configurationSha256,
				leaseOwner,
			},
			randomUUID(),
		);
	const original = recorder(randomUUID());
	const replacement = recorder(randomUUID());
	const cutoff = await dbTime();
	const read = (since = cutoff) =>
		ordinary.begin("isolation level repeatable read read only", (tx) =>
			readSessionRecoveryWriterObservationsV1(tx, [podUid], since),
		);
	try {
		await original.publish(running);
		expect(await read()).toEqual([]);
		await original.publish(running);
		const [first] = await read();
		if (!first) throw new Error("Missing original paired witness");
		expect(first).toMatchObject({ podUid, configurationSha256, ...running() });
		const [sameTime] = await ordinary<{ at: string; earlier: string }[]>`
			select previous_at::text as at, (previous_at - interval '1 microsecond')::text as earlier
			from platform.session_recovery_writer_observations where store_id = ${first.storeId}`;
		if (!sameTime) throw new Error("Missing predecessor time");
		expect(await read(sameTime.at)).toEqual([]);
		expect(await read(sameTime.earlier)).toHaveLength(1);
		await replacement.publish(running);
		expect(await read()).toEqual([]);
		await replacement.publish(running);
		expect(await read()).toEqual([]);
		original.close();
		const afterClose = await dbTime();
		expect(await read(afterClose)).toEqual([]);
		await ordinary`update platform.session_recovery_writer_observations
			set expires_at = clock_timestamp() where store_id = ${first.storeId}`;
		await replacement.publish(running);
		await replacement.publish(running);
		const [next] = await read(afterClose);
		expect(next?.leaseOwner).toBeDefined();
		expect(next?.leaseOwner).not.toBe(first.leaseOwner);
	} finally {
		original.close();
		replacement.close();
	}
}, 25_000);

it("finds both real commits only in the actual business database when another database has the same name", async () => {
	const second = await startPostgresTestDatabase("same-name-recovery-database");
	const secondClient = postgres(second.databaseUrl);
	const identity = writer();
	const observer = createSessionRecoveryWriterObserverV1(ordinary, identity);
	try {
		await migratePlatformDatabase(second);
		const cutoff = await dbTime();
		await observer.publish(running);
		await observer.publish(running);
		expect(new URL(second.databaseUrl).pathname).toBe(ordinaryUrl.pathname);
		expect(
			await readSessionRecoveryWriterObservationsV1(
				ordinary,
				[identity.podUid],
				cutoff,
			),
		).toHaveLength(1);
		expect(
			await readSessionRecoveryWriterObservationsV1(
				secondClient,
				[identity.podUid],
				cutoff,
			),
		).toEqual([]);
	} finally {
		observer.close();
		await secondClient.end();
		await second.stop();
	}
}, 90_000);
