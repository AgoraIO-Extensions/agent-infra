import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migratePlatformDatabase } from "./migrate.js";
import {
	openPostgresTestClient,
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.js";
import { seedWorkspaceCheckpointExecution } from "./workspace-checkpoint.fixture.js";
import { PostgresWorkspaceCheckpointStoreV1 } from "./workspace-checkpoint-store.js";

let database: PostgresTestDatabase;
let sql: ReturnType<typeof openPostgresTestClient>;
let store: PostgresWorkspaceCheckpointStoreV1;

beforeAll(async () => {
	database = await startPostgresTestDatabase("workspace-checkpoint");
	await migratePlatformDatabase({ databaseUrl: database.databaseUrl });
	sql = openPostgresTestClient(database);
	store = new PostgresWorkspaceCheckpointStoreV1(database.databaseUrl);
}, 120_000);

afterAll(async () => {
	await store?.close();
	await sql?.end();
	await database?.stop();
});

it("resolves an original checkpoint operation once, without carrying its authority across a fence", async () => {
	const fixture = await seedWorkspaceCheckpointExecution(sql);
	const request = {
		sessionId: fixture.sessionId,
		purpose: "round" as const,
		operationId: fixture.operationId,
		authorize: (scope: {
			agentId: string;
			actorId: string;
			resourceFence: number;
		}) =>
			scope.agentId === "checkpoint-agent" &&
			scope.actorId === "checkpoint-owner" &&
			scope.resourceFence === 1,
	};
	const full = {
		kind: "full" as const,
		baseSequence: 0,
		workspaceBytes: 4,
		parts: [{ sizeBytes: 4, sha256: "a".repeat(64) }],
	};
	const limits = { maxDeltas: 2, maxDeltaBytes: 8, maxPartBytes: 1024 };
	const [first, retry] = await Promise.all([
		store.reserve(request, full, limits),
		store.reserve(request, full, limits),
	]);
	expect(first).toMatchObject({ outcome: "upload", intent: { sequence: 1 } });
	expect(retry).toEqual(first);
	expect(
		await store.reserve(request, { ...full, workspaceBytes: 5 }, limits),
	).toEqual({ outcome: "conflict" });
	await sql`update platform.session_sandbox_allocations set resource_fence=2 where conversation_id=${fixture.sessionId}`;
	expect(await store.reserve(request, full, limits)).toBeUndefined();
});

it("keeps both recovery chains across a failed compaction and deletes only retired fixed versions after a retry", async () => {
	const fixture = await seedWorkspaceCheckpointExecution(sql);
	let request = {
		sessionId: fixture.sessionId,
		purpose: "round" as const,
		operationId: fixture.operationId,
		authorize: () => true,
	};
	const limits = { maxDeltas: 2, maxDeltaBytes: 32, maxPartBytes: 1024 };
	const delta = {
		kind: "delta" as const,
		baseSequence: 0,
		workspaceBytes: 4,
		parts: [{ sizeBytes: 4, sha256: "a".repeat(64) }],
	};
	const selected: { objectRef: string; version: string }[] = [];
	const verify = vi.fn().mockResolvedValue(true);
	async function stage(
		sequence: number,
		baseSequence: number,
		kind: "delta" | "full",
	) {
		const result = await store.reserve(
			request,
			{ ...delta, kind, baseSequence },
			limits,
		);
		if (result?.outcome !== "upload")
			throw new Error("Expected a checkpoint upload");
		const [part] = result.intent.parts;
		if (!part) throw new Error("Expected a checkpoint part");
		const version = `fixed-v${sequence}`;
		selected.push({ objectRef: part.objectRef, version });
		expect(
			await store.recordPart(request, 0, part.objectRef, {
				version,
				etag: `etag-${sequence}`,
				sha256: part.sha256,
				sizeBytes: part.sizeBytes,
				mediaType: "application/octet-stream",
			}),
		).toBe(true);
	}
	async function next(sequence: number) {
		const executionId = randomUUID();
		const operationId = randomUUID();
		await sql`update platform.conversation_executions set status='completed' where conversation_id=${fixture.sessionId}`;
		await sql`insert into platform.conversation_executions
			(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id, status,
			 session_generation, authorization_revision, created_at, sandbox_id, managed_runtime_target,
			 required_checkpoint_sequence, checkpoint_admission)
			select ${executionId}, conversation_id, agent_id, actor_id, channel_id, ${executionId},
				'processing', session_generation, authorization_revision, now(), sandbox_id, managed_runtime_target,
				${sequence}, checkpoint_admission || jsonb_build_object('operationId', ${operationId}::text, 'baseSequence', ${sequence - 1}::bigint)
			from platform.conversation_executions where execution_id=${fixture.executionId}`;
		await sql`update platform.session_sandbox_allocations set checkpoint_last_sequence=${sequence} where conversation_id=${fixture.sessionId}`;
		request = { ...request, operationId };
	}

	await stage(1, 0, "full");
	await expect(store.confirm(request, verify)).resolves.toEqual({
		outcome: "saved",
		sequence: 1,
	});
	await next(2);
	await stage(2, 1, "delta");
	await expect(store.confirm(request, verify)).resolves.toEqual({
		outcome: "saved",
		sequence: 2,
	});
	await next(3);
	await expect(
		store.reserve(request, { ...delta, baseSequence: 2 }, limits),
	).resolves.toEqual({ outcome: "full_required" });
	await stage(3, 2, "full");
	await expect(store.confirm(request, async () => false)).resolves.toEqual({
		outcome: "incomplete",
	});
	const removal = vi
		.fn<(ref: string, version: string) => Promise<void>>()
		.mockResolvedValue();
	await store.cleanup(fixture.sessionId, removal);
	expect(removal).not.toHaveBeenCalled();
	await expect(store.confirm(request, verify)).resolves.toEqual({
		outcome: "saved",
		sequence: 3,
	});
	await store.cleanup(fixture.sessionId, removal);
	expect(removal).not.toHaveBeenCalled();

	await next(4);
	await stage(4, 3, "delta");
	const parallel = await Promise.all([
		store.confirm(request, verify),
		store.confirm(request, verify),
	]);
	expect(parallel).toEqual([
		{ outcome: "saved", sequence: 4 },
		{ outcome: "saved", sequence: 4 },
	]);
	removal.mockRejectedValueOnce(new Error("simulated storage disconnect"));
	await expect(store.cleanup(fixture.sessionId, removal)).rejects.toThrow(
		"simulated storage disconnect",
	);
	removal.mockClear();
	await store.cleanup(fixture.sessionId, removal);
	expect(removal.mock.calls).toEqual(
		selected.slice(0, 2).map(({ objectRef, version }) => [objectRef, version]),
	);
	removal.mockClear();
	await store.cleanup(fixture.sessionId, removal);
	expect(removal).not.toHaveBeenCalled();
});
