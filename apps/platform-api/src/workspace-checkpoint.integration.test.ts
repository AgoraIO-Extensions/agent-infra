import { createHash } from "node:crypto";
import {
	createS3ObjectStorageV1,
	FakeObjectStorageV1,
	type ObjectStorageDataV1,
} from "@agent-infra/object-storage";
import {
	type SessionSandboxReconciliationClaimV1,
	sessionSandboxFileExchangeTokenV1,
} from "@agent-infra/platform-core";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startMinioFileFixtureV1 } from "../../../packages/object-storage/src/minio.test-support.js";
import { migratePlatformDatabase } from "../../../packages/platform-store/src/migrate.js";
import {
	openPostgresTestClient,
	startPostgresTestDatabase,
} from "../../../packages/platform-store/src/postgres-test.js";
import { seedWorkspaceCheckpointExecution } from "../../../packages/platform-store/src/workspace-checkpoint.fixture.js";
import { PostgresWorkspaceCheckpointStoreV1 } from "../../../packages/platform-store/src/workspace-checkpoint-store.js";
import { HttpProtocolError } from "./http/common.js";
import { registerWorkspaceCheckpointRoutesV1 } from "./http/workspace-checkpoint-routes.js";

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

function appFor(storage: ObjectStorageDataV1, admissionLimit = maxPartBytes) {
	const app = new Hono();
	app.onError((error, context) => {
		if (error instanceof HttpProtocolError)
			return context.text(error.message, error.status);
		throw error;
	});
	registerWorkspaceCheckpointRoutesV1(app, {
		store,
		storage,
		maxConcurrentTransfers: 2,
		timeoutMs: 10_000,
		maxDeltas: 2,
		maxDeltaBytes: 4 * 1024,
		maxPartBytes: admissionLimit,
		services: [{ token, agentIds: ["checkpoint-agent"] }],
	});
	return app;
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

it.each(["fake", "s3"] as const)(
	"transfers a confirmed checkpoint over %s and fences out foreign, stale and wrong-purpose callers",
	async (backend) => {
		const storage =
			backend === "fake"
				? new FakeObjectStorageV1({
						contentPolicy: "workspace-checkpoint",
						maxObjectBytes: maxPartBytes,
					})
				: s3;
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
