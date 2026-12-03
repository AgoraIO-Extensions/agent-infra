import { randomUUID } from "node:crypto";
import type { SessionSandboxReconciliationClaimV1 } from "@agent-infra/platform-core";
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
	await store.cleanupPending({
		remove: vi.fn(),
		fenceUpload: async () => ({ version: "fence" }),
		scan: async () => ({ objects: [], cursor: null }),
	});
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
	const full = {
		...delta,
		kind: "full" as const,
		parts: Array.from(
			{ length: 18 },
			() => delta.parts[0] as (typeof delta.parts)[number],
		),
	};
	async function stage(
		sequence: number,
		baseSequence: number,
		kind: "delta" | "full",
	) {
		const result = await store.reserve(
			request,
			{ ...(sequence === 1 ? full : delta), kind, baseSequence },
			limits,
		);
		if (result?.outcome !== "upload")
			throw new Error("Expected a checkpoint upload");
		for (const [index, part] of result.intent.parts.entries()) {
			const version = `fixed-v${sequence}-${index}`;
			selected.push({ objectRef: part.objectRef, version });
			expect(
				await store.recordPart(request, index, part.objectRef, {
					version,
					etag: `etag-${sequence}-${index}`,
					sha256: part.sha256,
					sizeBytes: part.sizeBytes,
					mediaType: "application/octet-stream",
				}),
			).toBe(true);
		}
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
	await expect(
		store.reserve(request, full, { ...limits, maxPartBytes: 1 }),
	).resolves.toEqual({ outcome: "saved", sequence: 1 });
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
	const storage = {
		remove: removal,
		fenceUpload: async () => {
			throw new Error("confirmed parts already have versions");
		},
		scan: async () => {
			throw new Error("confirmed parts already have versions");
		},
	};
	await store.cleanupPending(storage);
	expect(removal).not.toHaveBeenCalled();
	await expect(store.confirm(request, verify)).resolves.toEqual({
		outcome: "saved",
		sequence: 3,
	});
	await store.cleanupPending(storage);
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
	await expect(store.cleanupPending(storage)).resolves.toBe(true);
	expect(removal.mock.calls).toHaveLength(16);
	const retried = new PostgresWorkspaceCheckpointStoreV1(database.databaseUrl);
	try {
		await expect(retried.cleanupPending(storage)).resolves.toBe(true);
		await expect(retried.cleanupPending(storage)).resolves.toBe(false);
	} finally {
		await retried.close();
	}
	const retired = selected
		.slice(0, 19)
		.map(({ objectRef, version }) => [objectRef, version]);
	expect(removal.mock.calls).toHaveLength(retired.length + 1);
	expect(removal.mock.calls).toEqual(expect.arrayContaining(retired));
	expect(
		removal.mock.calls.filter(([ref]) => ref === selected[0]?.objectRef),
	).toHaveLength(2);
});

it.each(["replaced", "settled"] as const)(
	"admits immediate frozen save and reconciles an unpinned object after a %s round",
	async (mode) => {
		const fixture = await seedWorkspaceCheckpointExecution(sql);
		const [row] = await sql<
			{ sandbox_id: string }[]
		>`select sandbox_id from platform.session_sandbox_allocations where conversation_id=${fixture.sessionId}`;
		if (!row) throw new Error("Expected a Sandbox");
		const request = {
			sessionId: fixture.sessionId,
			purpose: "round" as const,
			operationId: fixture.operationId,
			authorize: () => true,
		};
		const reserved = await store.reserve(
			request,
			{
				kind: "full",
				baseSequence: 0,
				workspaceBytes: 1,
				parts: [{ sizeBytes: 1, sha256: "a".repeat(64) }],
			},
			{ maxDeltas: 2, maxDeltaBytes: 32, maxPartBytes: 1024 },
		);
		if (reserved?.outcome !== "upload" || !reserved.intent.parts[0])
			throw new Error("Expected reserved part");
		const ref = reserved.intent.parts[0].objectRef;
		const fence = mode === "replaced" ? 2 : 1;
		const itemId = `checkpoint-lease:${fixture.sessionId}`;
		const claim = {
			purpose: "prepare",
			sandbox: {
				sessionId: fixture.sessionId,
				sandboxId: row.sandbox_id,
				generation: 1,
			},
			itemId,
			resourceFence: fence,
			deliveryFence: 1,
			leaseOwner: "worker",
		} as SessionSandboxReconciliationClaimV1;

		await sql`insert into platform.outbox_items
		(id, scope_type, scope_id, operation, payload, status, trace_id, lease_owner, delivery_fence, lease_expires_at)
		values (${itemId}, 'conversation', ${fixture.sessionId}, 'conversation.sandbox.reconcile.v1',
			'{"sessionGeneration":1}', 'processing', 'trace', 'worker', 1, now()+interval '30 seconds')`;
		if (mode === "replaced") {
			await sql`update platform.session_sandbox_allocations set resource_fence=2, status='applying' where sandbox_id=${row.sandbox_id}`;
			expect(await store.authorizeRestore(claim)).toMatchObject({
				sequence: 0,
			});
		} else {
			await sql`update platform.conversation_executions set status='failed' where execution_id=${fixture.executionId}`;
		}
		await sql`update platform.session_sandbox_allocations set desired_state='stopped' where sandbox_id=${row.sandbox_id}`;
		const save = await store.authorizeFrozenSave({
			claim: {
				...claim,
				purpose: "drain",
				drainComputeAllowed: true,
				lifecycle: { source: { resourceFence: fence } } as NonNullable<
					SessionSandboxReconciliationClaimV1["lifecycle"]
				>,
			},
			podUid: `${row.sandbox_id}-Pod`,
			proofId: "proof",
		});
		expect(save).toMatchObject({ sequence: 2 });

		const storage = {
			fenceUpload: vi.fn().mockResolvedValue({ version: "fence" }),
			scan: vi.fn().mockResolvedValue({
				cursor: null,
				objects: [
					{ objectRef: ref, version: "committed-before-record" },
					{ objectRef: ref, version: "fence" },
				],
			}),
			remove: vi
				.fn()
				.mockRejectedValueOnce(new Error("lost cleanup response"))
				.mockResolvedValue(undefined),
		};
		await expect(store.cleanupPending(storage)).resolves.toBe(true);
		await expect(store.cleanupPending(storage)).resolves.toBe(true);
		await expect(store.cleanupPending(storage)).resolves.toBe(false);
		expect(storage.fenceUpload.mock.calls).toEqual([[ref], [ref]]);
		expect(storage.remove.mock.calls).toEqual([
			[ref, "committed-before-record"],
			[ref, "committed-before-record"],
		]);
	},
);
