import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
	createS3ObjectStorageV1,
	FakeObjectStorageV1,
	type ObjectStorageDataV1,
} from "@agent-infra/object-storage";
import {
	type SessionSandboxReconciliationClaimV1,
	sessionSandboxFileExchangeTokenV1,
} from "@agent-infra/platform-core";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startMinioFileFixtureV1 } from "../../../packages/object-storage/src/minio.test-support.js";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import {
	openPostgresTestClient,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import {
	seedNextWorkspaceCheckpointExecution,
	seedWorkspaceCheckpointExecution,
} from "../../../packages/platform-store/src/workspace-checkpoint.fixture.js";
import { PostgresWorkspaceCheckpointStoreV1 } from "../../../packages/platform-store/src/workspace-checkpoint-store.js";
import { HttpProtocolError } from "./http/common.js";
import { registerWorkspaceCheckpointRoutesV1 } from "./http/workspace-checkpoint-routes.js";
import { loadPlatformApiAssembly } from "./index.js";

const maxPartBytes = 2 * 1024 ** 2;

let database: Awaited<ReturnType<typeof startPostgresTestDatabase>>;
let minio: Awaited<ReturnType<typeof startMinioFileFixtureV1>>;
let s3: ReturnType<typeof createS3ObjectStorageV1>;
let sql: ReturnType<typeof openPostgresTestClient>;
let store: PostgresWorkspaceCheckpointStoreV1;

beforeAll(async () => {
	database = await startPostgresTestDatabase("checkpoint-data-plane");
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	minio = await startMinioFileFixtureV1(
		"workspace-checkpoint",
		undefined,
		maxPartBytes,
	);
	s3 = createS3ObjectStorageV1({
		...minio.configuration,
		prefix: minio.prefix,
		contentPolicy: "workspace-checkpoint",
	});
	sql = openPostgresTestClient(database);
	store = new PostgresWorkspaceCheckpointStoreV1(database.databaseUrl);
}, 120_000);

afterAll(async () => {
	await store?.close();
	await sql?.end();
	s3?.close();
	await minio?.close();
	await database?.stop();
});

const token = "workspace-checkpoint-test-service-value";
const namespace = "fixture-sandboxes";
const root = "/internal/v1/files/conversations";

it("keeps the latest Pi approval when an older API starts again during rollout or rollback", async () => {
	const fixture = new URL(
		"../../../tests/fixtures/platform-api-deployment.mjs",
		import.meta.url,
	).href;
	const profile = {
		namespace,
		templateImage: `registry.example.test/pi@sha256:${"a".repeat(64)}`,
		initImage: `registry.example.test/worker@sha256:${"b".repeat(64)}`,
		volumeBytes: 16 * 1024 ** 3,
		ephemeralStorageBytes: 20 * 1024 ** 3,
	};
	const start = async (
		revision?: number,
		configured: typeof profile | null = null,
		fail = false,
	) => {
		const source = `
			import { createPlatformApiAssemblyInput as fixture } from ${JSON.stringify(fixture)};
			export function createPlatformApiAssemblyInput() {
				return { ...fixture(), databaseUrl: ${JSON.stringify(database.databaseUrl)}, ${fail ? "wecomApplicationSetup: {}" : ""} };
			}
			export const workspaceCheckpointDeploymentApproval = ${revision === undefined ? "undefined" : JSON.stringify({ revision, profile: configured })};
		`;
		const assembly = await loadPlatformApiAssembly(
			`data:text/javascript,${encodeURIComponent(source)}`,
		);
		await assembly.close();
	};
	const expectApproval = async (revision: number, profile: unknown) =>
		expect(
			await sql`select revision::int as revision, profile from platform.workspace_checkpoint_deployment_profiles where template_id='pi'`,
		).toEqual([{ revision, profile }]);
	await start(10);
	await start(11, profile);
	await start(10);
	await start();
	await start(11, profile);
	await expectApproval(11, profile);
	await expect(start(11, null)).rejects.toThrow(
		"Platform API deployment dependencies are unavailable",
	);
	await expect(start(12, null, true)).rejects.toThrow(
		"WeCom application setup requires encryption keys",
	);
	await expectApproval(11, profile);
	await start(13);
	await start(11, profile);
	await expectApproval(13, null);
});

function appFor(
	storage: ObjectStorageDataV1,
	admissionLimit = maxPartBytes,
	transferLimits = { maxConcurrentTransfers: 2, timeoutMs: 10_000 },
) {
	const app = new Hono();
	app.onError((error, context) => {
		if (error instanceof HttpProtocolError)
			return context.text(error.message, error.status);
		throw error;
	});
	registerWorkspaceCheckpointRoutesV1(app, {
		store,
		storage,
		...transferLimits,
		maxDeltas: 2,
		maxDeltaBytes: 4 * 1024,
		maxPartBytes: admissionLimit,
		services: [{ token, agentIds: ["checkpoint-agent"] }],
	});
	return app;
}

function storageFor(backend: "fake" | "s3") {
	return backend === "fake"
		? new FakeObjectStorageV1({
				contentPolicy: "workspace-checkpoint",
				maxObjectBytes: maxPartBytes,
			})
		: s3;
}

async function binding(sessionId: string) {
	const [row] = await sql<{ sandbox_id: string }[]>`select sandbox_id
		from platform.session_sandbox_allocations where conversation_id=${sessionId}`;
	if (!row) throw new Error("Missing checkpoint test Sandbox");
	return row.sandbox_id;
}

function headers(
	sandboxId: string,
	operationId: string,
	resourceFence = 1,
	generation = 1,
) {
	return {
		Authorization: `Bearer ${sessionSandboxFileExchangeTokenV1(token, {
			sandboxId,
			namespace,
			generation,
			resourceFence,
		})}`,
		"X-Platform-Checkpoint-Operation": operationId,
	};
}

async function stageCheckpoint(storage: ObjectStorageDataV1, record = true) {
	const fixture = await seedWorkspaceCheckpointExecution(sql);
	const auth = headers(await binding(fixture.sessionId), fixture.operationId);
	const path = `${root}/${fixture.sessionId}/checkpoints/round`;
	const bytes = Buffer.from("checkpoint part");
	const setup = appFor(storage);
	const intent = await setup.request(path, {
		method: "POST",
		headers: { ...auth, "Content-Type": "application/json" },
		body: JSON.stringify({
			kind: "full",
			baseSequence: 0,
			workspaceBytes: bytes.length,
			parts: [
				{
					sizeBytes: bytes.length,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				},
			],
		}),
	});
	expect(intent.status).toBe(200);
	const upload = {
		method: "PUT",
		headers: {
			...auth,
			"Content-Type": "application/octet-stream",
			"Content-Length": String(bytes.length),
		},
		body: bytes,
	};
	if (record)
		expect((await setup.request(`${path}/parts/0`, upload)).status).toBe(204);
	return { fixture, path, upload, confirm: { method: "POST", headers: auth } };
}

it("lets another session verify while confirmation waits on a PostgreSQL row lock past its deadline", async () => {
	const storage = storageFor("fake");
	const blocked = await stageCheckpoint(storage);
	const other = await stageCheckpoint(storage);
	const locked = Promise.withResolvers<void>();
	const unlock = Promise.withResolvers<void>();
	const lock = sql.begin(async (transaction) => {
		await transaction`select id from platform.conversations where id=${blocked.fixture.sessionId} for update`;
		locked.resolve();
		await unlock.promise;
	});
	await locked.promise;
	const confirm = store.confirm.bind(store);
	const entered = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<void>();
	const storeCall = vi
		.spyOn(store, "confirm")
		.mockImplementationOnce(async (...args) => {
			entered.resolve();
			try {
				return await confirm(...args);
			} finally {
				exited.resolve();
			}
		});
	const inspected = vi.spyOn(storage, "inspect");
	const timeoutMs = 500;
	const app = appFor(storage, maxPartBytes, {
		maxConcurrentTransfers: 1,
		timeoutMs,
	});
	const first = app.request(`${blocked.path}/confirm`, blocked.confirm);
	try {
		await entered.promise;
		await delay(timeoutMs);
		expect(inspected).not.toHaveBeenCalled();
		expect(
			(await app.request(`${other.path}/confirm`, other.confirm)).status,
		).toBe(200);
		const failure = await Promise.race([first, delay(500, null)]);
		expect(failure?.status).toBe(503);
		unlock.resolve();
		await exited.promise;
		expect(inspected).toHaveBeenCalledTimes(1);
		expect(
			(await app.request(`${blocked.path}/confirm`, blocked.confirm)).status,
		).toBe(200);
	} finally {
		unlock.resolve();
		await lock;
		await first;
		await exited.promise;
		inspected.mockRestore();
		storeCall.mockRestore();
	}
});

it("releases the completed upload while its checkpoint receipt waits for the Store", async () => {
	const storage = storageFor("fake");
	const blocked = await stageCheckpoint(storage, false);
	const other = await stageCheckpoint(storage, false);
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const exited = Promise.withResolvers<void>();
	const record = store.recordPart.bind(store);
	const bookkeeping = vi
		.spyOn(store, "recordPart")
		.mockImplementationOnce(async (...args) => {
			entered.resolve();
			await resume.promise;
			try {
				return await record(...args);
			} finally {
				exited.resolve();
			}
		});
	const app = appFor(storage, maxPartBytes, {
		maxConcurrentTransfers: 1,
		timeoutMs: 500,
	});
	const first = app.request(`${blocked.path}/parts/0`, blocked.upload);
	try {
		await entered.promise;
		expect(
			(await app.request(`${other.path}/parts/0`, other.upload)).status,
		).toBe(204);
		const failure = await Promise.race([first, delay(1500, null)]);
		expect(failure?.status).toBe(503);
		resume.resolve();
		await exited.promise;
		expect(
			(await app.request(`${blocked.path}/confirm`, blocked.confirm)).status,
		).toBe(200);
	} finally {
		resume.resolve();
		await first;
		await exited.promise;
		bookkeeping.mockRestore();
	}
});

it.each([
	["fake", "cancel"],
	["fake", "timeout"],
	["s3", "cancel"],
	["s3", "timeout"],
] as const)(
	"keeps the %s verification slot until inspect settles after %s",
	async (backend, interruption) => {
		const storage = storageFor(backend);
		const { path, confirm: request } = await stageCheckpoint(storage);

		const timeoutMs = 750;
		const app = appFor(storage, maxPartBytes, {
			maxConcurrentTransfers: 1,
			timeoutMs,
		});
		const entered = Promise.withResolvers<AbortSignal | undefined>();
		const drain = Promise.withResolvers<void>();
		const inspect = storage.inspect.bind(storage);
		const slow = vi
			.spyOn(storage, "inspect")
			.mockImplementationOnce(async (ref, version, signal) => {
				entered.resolve(signal);
				await drain.promise;
				return inspect(ref, version, signal);
			});
		const disconnected = Promise.withResolvers<void>();
		const serverSettled = Promise.withResolvers<void>();
		const listening = Promise.withResolvers<number>();
		const server = serve(
			{
				hostname: "127.0.0.1",
				port: 0,
				fetch: (request) => {
					request.signal.addEventListener(
						"abort",
						() => disconnected.resolve(),
						{ once: true },
					);
					return Promise.resolve(app.fetch(request)).finally(() =>
						serverSettled.resolve(),
					);
				},
			},
			({ port }) => listening.resolve(port),
		);
		const controller = new AbortController();
		const first = fetch(
			`http://127.0.0.1:${await listening.promise}${path}/confirm`,
			{
				...request,
				signal: controller.signal,
			},
		);
		try {
			const signal = await Promise.race([
				entered.promise,
				first.then(() => {
					throw new Error("Expected confirmation to start inspecting");
				}),
			]);
			if (interruption === "timeout") {
				expect((await first).status).toBe(503);
			} else {
				controller.abort();
				await expect(first).rejects.toMatchObject({ name: "AbortError" });
				await disconnected.promise;
			}
			await serverSettled.promise;
			for (let attempt = 0; attempt < 2; attempt++)
				expect((await app.request(`${path}/confirm`, request)).status).toBe(
					503,
				);
			expect(slow).toHaveBeenCalledTimes(1);
			expect(signal?.aborted).toBe(true);

			drain.resolve();
			await expect
				.poll(async () => {
					const retry = await app.request(`${path}/confirm`, request);
					if (retry.ok)
						expect(await retry.json()).toEqual({
							outcome: "saved",
							sequence: 1,
						});
					return retry.status;
				})
				.toBe(200);
		} finally {
			controller.abort();
			drain.resolve();
			await first.catch(() => undefined);
			await serverSettled.promise;
			slow.mockRestore();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	},
	10_000,
);

it.each(["fake", "s3"] as const)(
	"transfers a confirmed checkpoint over %s and fences out foreign, stale and wrong-purpose callers",
	async (backend) => {
		const storage = storageFor(backend);
		let app = appFor(storage);
		const own = await seedWorkspaceCheckpointExecution(sql);
		const other = await seedWorkspaceCheckpointExecution(sql, "another-owner");
		const sandboxId = await binding(own.sessionId);
		const otherSandbox = await binding(other.sessionId);
		const round = `${root}/${own.sessionId}/checkpoints/round`;
		const bytes = Buffer.alloc(1024 ** 2 + 19, 253);
		const manifest = {
			kind: "full" as const,
			baseSequence: 0,
			workspaceBytes: bytes.length,
			parts: [
				{
					sizeBytes: bytes.length,
					sha256: createHash("sha256").update(bytes).digest("hex"),
				},
			],
		};
		const post = (target: string, auth: Record<string, string>) =>
			app.request(target, {
				method: "POST",
				headers: { ...auth, "Content-Type": "application/json" },
				body: JSON.stringify(manifest),
			});
		const denial = await post(
			`${root}/absent/checkpoints/round`,
			headers(sandboxId, own.operationId),
		);
		expect(denial.status).toBe(404);
		const denialBody = await denial.text();
		for (const [target, auth] of [
			[round, headers(otherSandbox, own.operationId)],
			[
				`${root}/${other.sessionId}/checkpoints/round`,
				headers(sandboxId, own.operationId),
			],
			[round, headers(sandboxId, own.operationId, 2)],
			[round, headers(sandboxId, own.operationId, 1, 2)],
			[
				round.replace("/round", "/restore"),
				headers(sandboxId, own.operationId),
			],
		] as const) {
			const denied = await post(target, auth);
			expect(denied.status).toBe(404);
			expect(await denied.text()).toBe(denialBody);
		}
		const auth = headers(sandboxId, own.operationId);
		const intent = await post(round, auth);
		expect(intent.status).toBe(200);
		expect(await intent.json()).toEqual({
			outcome: "upload",
			sequence: 1,
			received: [false],
		});
		app = appFor(storage, maxPartBytes / 2);
		const reopened = await post(round, auth);
		expect(reopened.status).toBe(200);
		expect(await reopened.json()).toEqual({
			outcome: "upload",
			sequence: 1,
			received: [false],
		});
		expect(
			(
				await post(
					`${root}/${other.sessionId}/checkpoints/round`,
					headers(otherSandbox, other.operationId),
				)
			).status,
		).toBe(400);
		const storedPart = await store.uploadPart(
			{
				sessionId: own.sessionId,
				purpose: "round",
				operationId: own.operationId,
				authorize: () => true,
			},
			0,
		);
		if (!storedPart) throw new Error("Expected a reserved part");
		const upload = (body: Buffer) =>
			app.request(`${round}/parts/0`, {
				method: "PUT",
				headers: {
					...auth,
					"Content-Type": "application/octet-stream",
					"Content-Length": String(bytes.length),
				},
				body,
			});
		expect((await upload(Buffer.alloc(bytes.length, 252))).status).toBe(409);
		expect((await upload(bytes)).status).toBe(204);
		expect((await upload(bytes)).status).toBe(204);
		for (let i = 0; i < 2; i++) {
			const result = await app.request(`${round}/confirm`, {
				method: "POST",
				headers: auth,
			});
			expect(result.status).toBe(200);
			expect(await result.json()).toEqual({ outcome: "saved", sequence: 1 });
		}

		if (backend === "s3") {
			await minio.replace(
				storedPart.objectRef,
				Buffer.from([3, 2, 1]),
				"application/octet-stream",
			);
		}
		const itemId = `prepare:${own.sessionId}`;
		await sql`update platform.session_sandbox_allocations set status='applying', resource_fence=2
		where conversation_id=${own.sessionId}`;
		await sql`insert into platform.outbox_items
		(id, scope_type, scope_id, operation, payload, status, trace_id, lease_owner, delivery_fence, lease_expires_at)
		values (${itemId}, 'conversation', ${own.sessionId}, 'conversation.sandbox.reconcile.v1',
			jsonb_build_object('sessionGeneration',1), 'processing', 'checkpoint-test', 'worker', 1, now() + interval '30s')`;
		const prepare = {
			purpose: "prepare",
			sandbox: { sessionId: own.sessionId, sandboxId, generation: 1 },
			resourceFence: 2,
			itemId,
			leaseOwner: "worker",
			deliveryFence: 1,
		} as SessionSandboxReconciliationClaimV1;
		const restore = await store.authorizeRestore(prepare);
		expect(restore?.sequence).toBe(1);
		if (!restore) throw new Error("Expected an active prepare");
		const restorePath = round.replace("/round", "/restore");
		const restoreAuth = headers(sandboxId, restore.operationId, 2);
		await sql`update platform.outbox_items set status='retry_scheduled',lease_owner=null,lease_expires_at=null where id=${itemId}`;
		expect(
			(await app.request(restorePath, { headers: restoreAuth })).status,
		).toBe(200);
		expect(
			(
				await app.request(restorePath, {
					headers: headers(sandboxId, restore.operationId),
				})
			).status,
		).toBe(404);
		expect((await post(round, restoreAuth)).status).toBe(404);
		for (const [target, credentials] of [
			[restorePath, headers(otherSandbox, restore.operationId, 2)],
			[restorePath.replace(own.sessionId, other.sessionId), restoreAuth],
			[restorePath, headers(sandboxId, restore.operationId, 2, 2)],
		] as const) {
			for (const suffix of ["", "/parts/0"]) {
				const rejected = await app.request(`${target}${suffix}`, {
					headers: credentials,
				});
				expect(rejected.status).toBe(404);
				expect(await rejected.text()).toBe(denialBody);
			}
		}
		const download = await app.request(`${restorePath}/parts/0`, {
			headers: restoreAuth,
		});
		expect(download.status).toBe(200);
		expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
		await sql`update platform.outbox_items set status='processing', lease_owner='successor',delivery_fence=2,lease_expires_at=now()+interval '30s' where id=${itemId}`;
		await expect(store.authorizeRestore(prepare)).resolves.toBeUndefined();
		await expect(
			store.authorizeRestore({
				...prepare,
				leaseOwner: "successor",
				deliveryFence: 2,
			}),
		).resolves.toEqual(restore);
		if (backend === "fake") {
			const single = appFor(storage, maxPartBytes, {
				maxConcurrentTransfers: 1,
				timeoutMs: 10_000,
			});
			const cancelStarted = Promise.withResolvers<void>();
			const drain = Promise.withResolvers<void>();
			const delayedDownload = vi
				.spyOn(storage, "download")
				.mockResolvedValueOnce(
					new ReadableStream<Uint8Array>({
						cancel() {
							cancelStarted.resolve();
							return drain.promise;
						},
					}),
				);
			const controller = new AbortController();
			const path = `${restorePath}/parts/0`;
			try {
				const interrupted = await single.request(path, {
					headers: restoreAuth,
					signal: controller.signal,
				});
				expect(interrupted.status).toBe(200);
				controller.abort();
				await expect(interrupted.arrayBuffer()).rejects.toThrow(
					"Checkpoint download interrupted",
				);
				await cancelStarted.promise;
				expect(
					(await single.request(path, { headers: restoreAuth })).status,
				).toBe(503);

				drain.resolve();
				await expect
					.poll(async () => {
						const retry = await single.request(path, { headers: restoreAuth });
						if (retry.ok)
							expect(Buffer.from(await retry.arrayBuffer()).equals(bytes)).toBe(
								true,
							);
						return retry.status;
					})
					.toBe(200);
			} finally {
				controller.abort();
				drain.resolve();
				delayedDownload.mockRestore();
			}

			const bounded = appFor(storage, maxPartBytes, {
				maxConcurrentTransfers: 1,
				timeoutMs: 750,
			});
			const revalidationStarted = Promise.withResolvers<void>();
			const resumeRevalidation = Promise.withResolvers<void>();
			const revalidationFinished = Promise.withResolvers<void>();
			const restore = store.restore.bind(store);
			const revalidation = vi
				.spyOn(store, "restore")
				.mockImplementationOnce(restore)
				.mockImplementationOnce(async (...args) => {
					revalidationStarted.resolve();
					await resumeRevalidation.promise;
					try {
						return await restore(...args);
					} finally {
						revalidationFinished.resolve();
					}
				});
			const closeStarted = Promise.withResolvers<void>();
			const closeFinished = Promise.withResolvers<void>();
			const heldDownload = vi.spyOn(storage, "download").mockResolvedValueOnce(
				new ReadableStream<Uint8Array>({
					cancel() {
						closeStarted.resolve();
						return closeFinished.promise;
					},
				}),
			);
			const waiting = bounded.request(path, { headers: restoreAuth });
			try {
				await revalidationStarted.promise;
				await closeStarted.promise;
				expect(
					(await bounded.request(path, { headers: restoreAuth })).status,
				).toBe(503);
				closeFinished.resolve();
				expect((await waiting).status).toBe(503);
				const retry = await bounded.request(path, { headers: restoreAuth });
				expect(retry.status).toBe(200);
				expect(Buffer.from(await retry.arrayBuffer()).equals(bytes)).toBe(true);
			} finally {
				resumeRevalidation.resolve();
				closeFinished.resolve();
				await waiting;
				await revalidationFinished.promise;
				heldDownload.mockRestore();
				revalidation.mockRestore();
			}
		}
		await sql`update platform.outbox_items set status='succeeded', lease_owner=null, lease_expires_at=null where id=${itemId}`;
		expect(
			(await app.request(restorePath, { headers: restoreAuth })).status,
		).toBe(404);
		// A request can lose its SQL write, or be in flight after a prior PUT was recorded.
		for (const recorded of [false, true]) {
			const orphan = await seedWorkspaceCheckpointExecution(sql);
			const orphanRequest = {
				sessionId: orphan.sessionId,
				purpose: "round" as const,
				operationId: orphan.operationId,
				authorize: () => true,
			};
			const reserved = await store.reserve(orphanRequest, manifest, {
				maxPartBytes,
				maxDeltas: 2,
				maxDeltaBytes: maxPartBytes,
			});
			if (reserved?.outcome !== "upload" || !reserved.intent.parts[0])
				throw new Error("Expected reserved part");
			const orphanPart = reserved.intent.parts[0];
			const putPending = () =>
				storage.upload({
					objectRef: orphanPart.objectRef,
					expiresAt: new Date(Date.now() + 10_000).toISOString(),
					descriptor: {
						sizeBytes: orphanPart.sizeBytes,
						sha256: orphanPart.sha256,
						name: "checkpoint-part",
						mediaType: "application/octet-stream",
					},
					body: new Response(bytes).body as ReadableStream<Uint8Array>,
				});
			const accepted = await putPending();
			if (recorded) {
				expect(
					await store.recordPart(
						orphanRequest,
						0,
						orphanPart.objectRef,
						accepted,
					),
				).toBe(true);
			}
			const retry = await store.uploadPart(orphanRequest, 0);
			expect(retry?.objectRef).toBe(orphanPart.objectRef);
			await sql`update platform.session_sandbox_allocations set resource_fence=2 where conversation_id=${orphan.sessionId}`;
			expect(
				await store.recordPart(
					orphanRequest,
					0,
					orphanPart.objectRef,
					accepted,
				),
			).toBe(false);
			expect(await store.cleanupPending(storage)).toBe(true);
			expect(
				await storage.inspect(orphanPart.objectRef, accepted.version),
			).toBeNull();
			await expect(putPending()).rejects.toMatchObject({ code: "conflict" });
		}
	},
);

it.each(["fake", "s3"] as const)(
	"fences an in-flight duplicate after its confirmed archive leaves both %s recovery chains",
	async (backend) => {
		const storage = storageFor(backend);
		const app = appFor(storage);
		const fixture = await seedWorkspaceCheckpointExecution(sql);
		const sandboxId = await binding(fixture.sessionId);
		const path = `${root}/${fixture.sessionId}/checkpoints/round`;
		const bytes = Buffer.from("checkpoint archive bytes");
		const descriptor = {
			sizeBytes: bytes.length,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
		async function reserve(
			operationId: string,
			sequence: number,
			partCount: number,
		) {
			const response = await app.request(path, {
				method: "POST",
				headers: {
					...headers(sandboxId, operationId),
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					kind: "full",
					baseSequence: sequence - 1,
					workspaceBytes: bytes.length,
					parts: Array.from({ length: partCount }, () => descriptor),
				}),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				outcome: "upload",
				sequence,
			});
		}
		async function selectedPart(operationId: string, index: number) {
			const part = await store.uploadPart(
				{
					sessionId: fixture.sessionId,
					purpose: "round",
					operationId,
					authorize: () => true,
				},
				index,
			);
			if (!part) throw new Error("Expected a reserved part");
			return part;
		}
		async function put(
			operationId: string,
			index: number,
			body: Buffer | ReadableStream<Uint8Array> = bytes,
		) {
			const request: RequestInit & { duplex: "half" } = {
				method: "PUT",
				headers: {
					...headers(sandboxId, operationId),
					"Content-Type": "application/octet-stream",
					"Content-Length": String(bytes.length),
				},
				body,
				duplex: "half",
			};
			return app.request(`${path}/parts/${index}`, request);
		}
		async function confirm(operationId: string, sequence: number) {
			const response = await app.request(`${path}/confirm`, {
				method: "POST",
				headers: headers(sandboxId, operationId),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ outcome: "saved", sequence });
		}

		await reserve(fixture.operationId, 1, 2);
		const read = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const delayed = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					read.resolve();
					await resume.promise;
					controller.enqueue(bytes);
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const duplicate = put(fixture.operationId, 0, delayed);
		try {
			await Promise.race([
				read.promise,
				duplicate.then(() => {
					throw new Error("Duplicate PUT ended before reading its body");
				}),
			]);
			expect((await put(fixture.operationId, 0)).status).toBe(204);
			expect((await put(fixture.operationId, 1)).status).toBe(204);
			const retired = await selectedPart(fixture.operationId, 0);
			const replaced = await selectedPart(fixture.operationId, 1);
			if (!retired.stored || !replaced.stored)
				throw new Error("Expected recorded versions");
			await confirm(fixture.operationId, 1);

			if (backend === "s3")
				await minio.replace(
					replaced.objectRef,
					Buffer.from("other version"),
					"application/octet-stream",
				);
			const replacement =
				backend === "s3" && (await storage.inspect(replaced.objectRef));
			if (backend === "s3" && !replacement)
				throw new Error("Expected same-key replacement");

			const retainedParts: Awaited<ReturnType<typeof selectedPart>>[] = [];
			for (const sequence of [2, 3]) {
				const operation = await seedNextWorkspaceCheckpointExecution(
					sql,
					fixture,
					sequence,
				);
				await reserve(operation, sequence, 1);
				expect((await put(operation, 0)).status).toBe(204);
				retainedParts.push(await selectedPart(operation, 0));
				await confirm(operation, sequence);
				expect(await store.cleanupPending(storage)).toBe(sequence === 3);
				if (sequence === 2)
					expect(
						await storage.inspect(retired.objectRef, retired.stored.version),
					).toEqual(retired.stored);
			}
			for (const part of retainedParts) {
				if (!part.stored) throw new Error("Expected a retained version");
				expect(
					await storage.inspect(part.objectRef, part.stored.version),
				).toEqual(part.stored);
			}
			expect(
				await storage.inspect(retired.objectRef, retired.stored.version),
			).toBeNull();
			expect(
				await storage.inspect(replaced.objectRef, replaced.stored.version),
			).toBeNull();
			if (replacement)
				expect(
					await storage.inspect(replaced.objectRef, replacement.version),
				).toEqual(replacement);

			resume.resolve();
			const late = await duplicate;
			await expect(storage.inspect(retired.objectRef)).rejects.toMatchObject({
				code: "conflict",
			});
			expect(late.status).toBe(409);
			const remaining = await storage.scan(null, 16, retired.objectRef);
			expect(remaining.objects).toHaveLength(1);
			expect(await store.cleanupPending(storage)).toBe(false);
		} finally {
			resume.resolve();
			await duplicate;
		}
	},
	30_000,
);
