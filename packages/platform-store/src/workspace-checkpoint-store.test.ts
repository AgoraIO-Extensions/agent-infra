import { randomUUID } from "node:crypto";
import {
	type WorkspaceCheckpointControlActionV1,
	workspaceCheckpointLimitBytesV1,
} from "@agent-infra/contracts/files";
import type {
	SessionSandboxLifecycleV1,
	SessionSandboxReconciliationClaimV1,
} from "@agent-infra/platform-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migratePlatformDatabase } from "./migrate.js";
import {
	openPostgresTestClient,
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.js";
import {
	seedNextWorkspaceCheckpointExecution,
	seedWorkspaceCheckpointExecution,
} from "./workspace-checkpoint.fixture.js";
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

it.each(["resume", "expire", "saved", "revoked", "lost"] as const)(
	"fences an idle checkpoint through takeover and %s",
	async (disposition) => {
		const fixture = await seedWorkspaceCheckpointExecution(sql);
		const [allocation] = await sql<
			{ sandbox_id: string }[]
		>`select sandbox_id from platform.session_sandbox_allocations where conversation_id=${fixture.sessionId}`;
		if (!allocation) throw new Error("Expected allocation");
		await sql`insert into platform.agents (id,current_configuration_revision,authorization_revision) values ('checkpoint-agent',1,'auth-original') on conflict (id) do nothing`;
		await sql`insert into platform.agent_applications (id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at, management_revision, approval_revision, desired_state, service_availability, workload_revision, fence)
		values ('checkpoint-application','checkpoint-agent','checkpoint-owner','Checkpoint Agent','Test','available','trace','request',now(),1,1,'running','ready',1,1) on conflict do nothing`;
		const sandbox = {
			schemaVersion: 1 as const,
			sessionId: fixture.sessionId,
			sandboxId: allocation.sandbox_id,
			generation: 1,
			agentId: "checkpoint-agent",
			principal: { kind: "user" as const, id: "checkpoint-owner" },
			channelId: "web",
			resourceName: `sandbox-${allocation.sandbox_id}`,
			workspaceScope: allocation.sandbox_id,
		};
		const podUid = `${sandbox.sandboxId}-Pod`;
		const lifecycle: SessionSandboxLifecycleV1 = {
			schemaVersion: 1,
			reason: "idle_reclaim",
			resumeRequested: disposition === "resume" || disposition === "revoked",
			stopReceipt: null,
			authority: {
				kind: "management",
				applicationId: "checkpoint-application",
				managementRevision: 1,
				managementFence: 1,
				workloadRevision: 1,
				targetDesiredState: "running",
			},
			source: { sandbox, resourceFence: 1, policy: null, observation: null },
		};
		const itemId = `checkpoint-control:${fixture.sessionId}`;
		const original = {
			purpose: "drain",
			drainComputeAllowed: true,
			sandbox,
			resourceFence: 1,
			itemId,
			deliveryFence: 1,
			leaseOwner: "worker-one",
			lifecycle,
		} as SessionSandboxReconciliationClaimV1;
		await sql`update platform.conversation_executions set status='failed' where execution_id=${fixture.executionId}`;
		await sql`update platform.session_sandbox_allocations set desired_state='stopped',status='applying',checkpoint_state='{"profile":{}}' where sandbox_id=${sandbox.sandboxId}`;
		await sql`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, status, trace_id, lease_owner, delivery_fence, lease_expires_at)
		values (${itemId}, 'conversation', ${fixture.sessionId}, 'conversation.sandbox.reconcile.v1',
		${sql.json({ sessionGeneration: 1, lifecycle } as unknown as Parameters<typeof sql.json>[0])}, 'processing', 'trace', 'worker-one', 1, now()+interval '1 minute')`;
		const readFence = async () =>
			Number(
				(
					await sql<
						{ resource_fence: string }[]
					>`select resource_fence from platform.session_sandbox_allocations where sandbox_id=${sandbox.sandboxId}`
				)[0]?.resource_fence,
			);
		const source = { podUid, absent: false };
		const plan = await store.planLifecycleCheckpoint(original, source);
		if (!plan) throw new Error("Expected freeze plan");
		const request = {
			action: "freeze",
			expectedPhase: "freezing",
			schemaVersion: 1,
			requestId: randomUUID(),
			agentId: sandbox.agentId,
			sessionId: sandbox.sessionId,
			sandboxId: sandbox.sandboxId,
			sessionGeneration: 1,
			podUid,
			resourceFence: 1,
			intentId: plan.intentId,
			itemId,
			deliveryFence: 1,
			leaseOwner: "worker-one",
		} as const;
		const admit = (action: WorkspaceCheckpointControlActionV1) =>
			store.admitLifecycleControl({
				request: action,
				expiresAt: Date.now() + 30_000,
				retryUnstarted: false,
				authorize: () => true,
			});
		await expect(admit(request)).resolves.toEqual({ outcome: "execute" });
		await sql`update platform.outbox_items set delivery_fence=2, lease_owner='worker-two' where id=${itemId}`;
		await expect(admit(request)).resolves.toBeUndefined();
		const successor = {
			...original,
			leaseOwner: "worker-two",
			deliveryFence: 2,
		};
		const current = {
			...request,
			requestId: randomUUID(),
			leaseOwner: "worker-two",
			deliveryFence: 2,
		};
		await expect(admit(current)).resolves.toEqual({ outcome: "verify" });
		const proofId = disposition === "saved" ? "_".repeat(256) : "_proof";
		await expect(
			store.recordLifecycleControlResult({
				claim: successor,
				intentId: plan.intentId,
				podUid,
				result: { action: "freeze", proofId: "_".repeat(257) },
			}),
		).resolves.toBe(false);
		await expect(
			store.recordLifecycleControlResult({
				claim: successor,
				intentId: plan.intentId,
				podUid,
				result: { action: "freeze", proofId },
			}),
		).resolves.toBe(true);
		const save = await store.authorizeFrozenSave({
			claim: successor,
			podUid,
			proofId,
		});
		if (!save) throw new Error("Expected save authorization");
		await expect(
			admit({
				...current,
				requestId: randomUUID(),
				action: "save",
				expectedPhase: "saving",
				sequence: save.sequence,
				operationId: save.operationId,
				proofId,
			}),
		).resolves.toEqual({ outcome: "execute" });
		await store.planLifecycleCheckpoint(successor, source);
		expect(await readFence()).toBe(1);
		const fileRequest = {
			sessionId: fixture.sessionId,
			purpose: "lifecycle" as const,
			operationId: save.operationId,
			authorize: () => true,
		};
		const limits = { maxDeltas: 2, maxDeltaBytes: 32, maxPartBytes: 1024 };
		if (disposition === "saved") {
			const hash = "a".repeat(64);
			const upload = await store.reserve(
				fileRequest,
				{
					kind: "full",
					baseSequence: 0,
					workspaceBytes: 4,
					parts: [{ sizeBytes: 4, sha256: hash }],
				},
				limits,
			);
			if (upload?.outcome !== "upload" || !upload.intent.parts[0])
				throw new Error("Expected frozen save upload");
			await expect(
				store.recordPart(fileRequest, 0, upload.intent.parts[0].objectRef, {
					version: "fixed",
					etag: "fixed-etag",
					sizeBytes: 4,
					sha256: hash,
					mediaType: "application/octet-stream",
				}),
			).resolves.toBe(true);
			await expect(
				store.confirm(fileRequest, async () => false),
			).resolves.toEqual({ outcome: "incomplete" });
			await store.planLifecycleCheckpoint(successor, source);
			expect(await readFence()).toBe(1);
			await expect(
				store.confirm(fileRequest, async () => true),
			).resolves.toEqual({ outcome: "saved", sequence: save.sequence });
			await store.planLifecycleCheckpoint(successor, source);
			expect(await readFence()).toBe(2);
			const [result] =
				await sql`select (payload->'lifecycle'->'checkpointDeletion') as deletion from platform.outbox_items where id=${itemId}`;
			expect(result?.deletion).toMatchObject({
				outcome: "saved",
				podUid,
				sequence: save.sequence,
			});
			return;
		}
		await expect(
			store.reserve(
				fileRequest,
				{
					kind: "over_limit",
					baseSequence: 0,
					workspaceBytes: workspaceCheckpointLimitBytesV1 + 1,
				},
				limits,
			),
		).resolves.toMatchObject({ outcome: "over_limit" });
		if (disposition === "expire" || disposition === "lost") {
			const lost = disposition === "lost";
			await store.planLifecycleCheckpoint(successor, source);
			expect(await readFence()).toBe(1);
			await sql`update platform.session_sandbox_allocations set checkpoint_state=jsonb_set(checkpoint_state,'{overLimitSince}', to_jsonb(${new Date(Date.now() - 86_400_001).toISOString()}::text)) where sandbox_id=${sandbox.sandboxId}`;
			await store.planLifecycleCheckpoint(successor, { podUid, absent: lost });
			expect(await readFence()).toBe(2);
			const [result] =
				await sql`select (payload->'lifecycle'->'checkpointDeletion') as deletion from platform.outbox_items where id=${itemId}`;
			expect(result?.deletion).toMatchObject({
				outcome: lost ? "pod_lost" : "over_limit",
				podUid,
				sequence: 0,
				...(lost
					? {}
					: {
							operationId: save.operationId,
							intentId: plan.intentId,
							expiredAt: expect.any(String),
						}),
			});
			const [expired] =
				await sql`select checkpoint_state->>'overLimitSince' as since, checkpoint_state->>'overLimitDiscardedAt' as expired from platform.session_sandbox_allocations where sandbox_id=${sandbox.sandboxId}`;
			expect(expired).toEqual({
				since: null,
				expired: lost ? expect.any(String) : result?.deletion.expiredAt,
			});
			await sql`update platform.session_sandbox_allocations set desired_state='running',status='applying' where sandbox_id=${sandbox.sandboxId}`;
			await sql`update platform.outbox_items set status='processing', payload=payload-'lifecycle',lease_owner='replacement',delivery_fence=3,lease_expires_at=now()+interval '30 seconds' where id=${itemId}`;
			await expect(
				store.authorizeRestore({
					...successor,
					purpose: "prepare",
					leaseOwner: "replacement",
					deliveryFence: 3,
					resourceFence: 2,
				}),
			).resolves.toMatchObject({ sequence: 0 });
			const replacementPodUid = `${podUid}-replacement`;
			await sql`update platform.session_sandbox_allocations set status='ready', resource_observation=jsonb_build_object('status', 'ready', 'resources', (
				select jsonb_agg(case when r->>'kind'='Pod' then r || jsonb_build_object('uid',${replacementPodUid}::text) else r end)
				from jsonb_array_elements(resource_observation->'resources') r
			)) where sandbox_id=${sandbox.sandboxId}`;
			const next = await seedNextWorkspaceCheckpointExecution(sql, fixture, 3);
			await sql`update platform.conversation_executions set checkpoint_admission=checkpoint_admission || '{"resourceFence":2,"baseSequence":0}'::jsonb,
				managed_runtime_target=managed_runtime_target || jsonb_build_object('sessionPodUid', ${replacementPodUid}::text)
				where checkpoint_admission->>'operationId'=${next}`;
			await expect(
				store.reserve(
					{
						sessionId: fixture.sessionId,
						purpose: "round",
						operationId: next,
						authorize: () => true,
					},
					{
						kind: "over_limit",
						baseSequence: 0,
						workspaceBytes: workspaceCheckpointLimitBytesV1 + 1,
					},
					limits,
				),
			).resolves.toMatchObject({ outcome: "over_limit" });
			const [active] =
				await sql`select (checkpoint_state->>'overLimitSince') >= (checkpoint_state->>'overLimitDiscardedAt') as restarting from platform.session_sandbox_allocations where sandbox_id=${sandbox.sandboxId}`;
			expect(active?.restarting).toBe(true);
		} else {
			await expect(
				store.planLifecycleCheckpoint(successor, source),
			).resolves.toMatchObject({ phase: "resuming", proofId });
			const resume = {
				...current,
				requestId: randomUUID(),
				action: "resume",
				expectedPhase: "resuming",
				proofId,
			} as const;
			await expect(admit(resume)).resolves.toEqual({ outcome: "execute" });
			if (disposition === "revoked") {
				await sql`update platform.conversations set authorization_revision='revoked' where id=${fixture.sessionId}`;
				await expect(
					admit({ ...resume, requestId: randomUUID() }),
				).resolves.toEqual({ outcome: "verify" });
			}
			await expect(
				store.recordLifecycleControlResult({
					claim: successor,
					intentId: plan.intentId,
					podUid,
					result: { action: "resume", proofId },
				}),
			).resolves.toBe(true);
			expect(await readFence()).toBe(1);
			const [result] =
				await sql`select desired_state,status from platform.session_sandbox_allocations where sandbox_id=${sandbox.sandboxId}`;
			expect(result).toMatchObject(
				disposition === "revoked"
					? { desired_state: "stopped", status: "applying" }
					: { desired_state: "running", status: "ready" },
			);
		}
		await expect(
			admit({ ...current, requestId: randomUUID() }),
		).resolves.toBeUndefined();
	},
);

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
		request = {
			...request,
			operationId: await seedNextWorkspaceCheckpointExecution(
				sql,
				fixture,
				sequence,
			),
		};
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
	const fenceUpload = vi.fn(async (_objectRef: string) => ({
		version: "fence",
	}));
	const storage = {
		remove: removal,
		fenceUpload,
		scan: async () => {
			throw new Error("confirmed parts already have versions");
		},
	};
	await store.cleanupPending(storage);
	expect(removal).not.toHaveBeenCalled();
	expect(fenceUpload).not.toHaveBeenCalled();
	await expect(store.confirm(request, verify)).resolves.toEqual({
		outcome: "saved",
		sequence: 3,
	});
	await store.cleanupPending(storage);
	expect(removal).not.toHaveBeenCalled();
	expect(fenceUpload).not.toHaveBeenCalled();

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
	expect(fenceUpload.mock.calls).toEqual(
		removal.mock.calls.map(([ref]) => [ref]),
	);
	for (const [index, fenced] of fenceUpload.mock.invocationCallOrder.entries())
		expect(fenced).toBeLessThan(removal.mock.invocationCallOrder[index] ?? 0);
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
