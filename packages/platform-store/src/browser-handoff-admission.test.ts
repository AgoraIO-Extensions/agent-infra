import { createHash } from "node:crypto";
import {
	type BrowserHandoffAdmissionPlanV1,
	type BrowserHandoffAdmissionRequestV1,
	type BrowserHandoffAdmissionStateV1,
	type BrowserHandoffCommandV1,
	browserHandoffAdmissionRequestDigestV1,
	type ConversationDispatchClaimV1,
	type ConversationExecutionAuthorityV1,
	createConversationDispatchUseCaseV1,
	createConversationEventUseCaseV1,
} from "@agent-infra/platform-core";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createBrowserSideEffectOperationAdapterV1 } from "../../../apps/platform-worker/src/browser-side-effect-operation.ts";
import { PostgresBrowserHandoffAdmissionTransactionV1 } from "./browser-handoff-admission.ts";
import { PostgresConversationDispatchStoreV1 } from "./conversation-dispatch.ts";
import { PostgresConversationEventTransactionV1 } from "./conversation-events.ts";
import { migratePlatformDatabase } from "./migrate.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";

const conversationId = "conversation-browser-handoff-store";
const agentId = "agent-browser-handoff-store";
const actorId = "actor-browser-handoff-store";
const executionId = "execution-browser-handoff-store";
const turnId = "turn-browser-handoff-store";
const authorizationRevision = "authorization-browser-handoff-store";

import { seedSessionSandboxFixture } from "./session-sandbox.fixture.ts";

let databaseUrl = "";
let client: ReturnType<typeof postgres>;
let testDatabase: PostgresTestDatabase | undefined;
let transaction: PostgresBrowserHandoffAdmissionTransactionV1;

const authority: ConversationExecutionAuthorityV1 = {
	schemaVersion: 1,
	actorId,
	agentId,
	channelId: "web",
	authorizationRevision,
	supportsSupplementaryInstruction: false,
};

function command(
	handoffId = "handoff-browser-handoff-store",
): BrowserHandoffCommandV1 {
	return { schemaVersion: 1, command: "take_over", handoffId };
}

function pause(
	handoffId = "handoff-browser-handoff-store",
): BrowserHandoffCommandV1 {
	return {
		schemaVersion: 1,
		command: "pause",
		handoffId,
	};
}

function sideEffect(
	commandValue:
		| "confirm_side_effect"
		| "reject_side_effect"
		| "cancel_side_effect",
	confirmationId = "confirmation-browser-handoff-store",
): BrowserHandoffCommandV1 {
	return { schemaVersion: 1, command: commandValue, confirmationId };
}

function request(
	idempotencyKey = "browser-handoff-key",
	commandValue = command(),
): {
	readonly request: BrowserHandoffAdmissionRequestV1;
	readonly input: Parameters<typeof transaction.admit>[0];
} {
	const requestValue: BrowserHandoffAdmissionRequestV1 = {
		schemaVersion: 1,
		conversationId,
		command: commandValue,
		idempotencyKey,
		requestId: `request-${idempotencyKey}`,
		traceId: `trace-${idempotencyKey}`,
	};
	return {
		request: requestValue,
		input: {
			command: requestValue,
			authority,
			requestDigest: browserHandoffAdmissionRequestDigestV1(requestValue),
		},
	};
}

function plan(
	input: Parameters<typeof transaction.admit>[0],
	state: BrowserHandoffAdmissionStateV1,
): BrowserHandoffAdmissionPlanV1 {
	const active = state.activeExecution;
	if (!active) throw new Error("missing active execution");
	const digest = createHash("sha256")
		.update(
			JSON.stringify({
				conversationId,
				actorId,
				idempotencyKey: input.command.idempotencyKey,
			}),
		)
		.digest("hex");
	return {
		schemaVersion: 1,
		kind: "browser-handoff",
		conversationId,
		agentId,
		actorId,
		channelId: "web",
		executionId: active.executionId,
		turnId: active.turnId,
		sessionGeneration: active.sessionGeneration,
		deliveryFence: active.deliveryFence,
		hostSessionRef: "host-browser-handoff-store",
		command: input.command.command,
		outbox: {
			id: `conversation:browser-handoff:${digest}`,
			operation: "conversation.browser.handoff.v1",
			payload: {
				schemaVersion: 1,
				conversationId,
				agentId,
				actorId,
				channelId: "web",
				executionId: active.executionId,
				turnId: active.turnId,
				sessionGeneration: active.sessionGeneration,
				deliveryFence: active.deliveryFence,
				command: input.command.command,
			},
			requestId: input.command.requestId,
			traceId: input.command.traceId,
		},
		result: {
			schemaVersion: 1,
			status: "submitted",
			conversationId,
			executionId: active.executionId,
			command: input.command.command.command,
		},
		idempotency: {
			scopeType: "conversation",
			scopeId: conversationId,
			actorId,
			key: input.command.idempotencyKey,
			requestDigest: input.requestDigest,
		},
	};
}

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("browser-handoff-admission");
	databaseUrl = testDatabase.databaseUrl;
	await migratePlatformDatabase({ databaseUrl });
	client = postgres(databaseUrl, { max: 5, onnotice: () => {} });
	transaction = new PostgresBrowserHandoffAdmissionTransactionV1({
		databaseUrl,
	});
}, 120_000);

afterEach(async () => {
	await client`delete from platform.audit_events where target_id=${executionId}`;
	await client`truncate platform.conversations cascade`;
	await client`truncate platform.agents cascade`;
	await client`truncate platform.outbox_items, platform.idempotency_records`;
});

afterAll(async () => {
	await transaction?.close();
	await client?.end();
	await testDatabase?.stop();
});

async function seed(status: "active" | "ready" = "active") {
	await client`insert into platform.agents
		(id, current_configuration_revision, authorization_revision)
		values (${agentId}, 1, ${authorizationRevision})`;
	await client`insert into platform.conversations
		(id, agent_id, actor_id, principal_type, channel_id, status,
		 session_generation, host_session_ref, authorization_revision,
		 last_conversation_cursor, created_at, updated_at)
		values (${conversationId}, ${agentId}, ${actorId}, 'user', 'web', ${status},
		 1, 'host-browser-handoff-store', ${authorizationRevision}, 0, now(), now())`;
	await client`insert into platform.conversation_executions
		(execution_id, conversation_id, agent_id, actor_id, principal_type, channel_id,
		 turn_id, status, session_generation, delivery_fence, authorization_revision,
		 created_at, updated_at)
		values (${executionId}, ${conversationId}, ${agentId}, ${actorId}, 'user', 'web',
		 ${turnId}, 'processing', 1, 7, ${authorizationRevision}, now(), now())`;
}

async function seedConfirmation(
	expiresAt = new Date(Date.now() + 60_000),
	resourceFence = 1,
) {
	const confirmationId = "confirmation-browser-handoff-store";
	const payload = {
		type: "browser.side_effect",
		status: "pending",
		confirmationId,
		requestedAt: new Date(Date.now() - 120_000).toISOString(),
		expiresAt: expiresAt.toISOString(),
		operation: "click",
		targetOrigin: "https://example.test",
		redactedTargetSummary: "提交表单",
		binding: {
			subjectId: actorId,
			agentId,
			conversationId,
			executionId,
			sessionGeneration: 1,
			resourceFence,
			workloadRevision: 1,
			imageDigest: "sha256:" + "a".repeat(64),
			capabilityVersion: 1,
			capabilityRevision: 1,
			pageRevision: 1,
			actionId: "action",
			confirmationId,
			operationRef: "operation",
			attemptRef: "attempt",
		},
	};
	await client`insert into platform.conversation_events
		(event_id, conversation_id, execution_id, adapter_event_key, sequence, conversation_cursor, event_type, event_payload, event_digest,source,runtime_cursor,occurred_at)
		values ('side-effect',${conversationId},${executionId},'event',1,1,'browser.side_effect',${client.json(payload)},${createHash("sha256").update(JSON.stringify(payload)).digest("hex")},'runtime','1',now())`;
}

describe("Postgres Browser handoff admission", () => {
	it("requires an unexpired original confirmation and accepts a single decision across idempotency keys", async () => {
		await seed();
		await seedSessionSandboxFixture(client, conversationId);
		const submit = (key: string, commandValue: BrowserHandoffCommandV1) => {
			const { input } = request(key, commandValue);
			return transaction.admit(
				input,
				async (state) => plan(input, state),
				async () => true,
			);
		};
		const confirm = sideEffect("confirm_side_effect");
		const cancel = sideEffect("cancel_side_effect");
		await expect(submit("missing", confirm)).resolves.toMatchObject({
			outcome: "stale",
		});
		await seedConfirmation(new Date(Date.now() - 1));
		await expect(submit("expired", confirm)).resolves.toMatchObject({
			outcome: "stale",
		});
		await client`delete from platform.conversation_events where conversation_id = ${conversationId}`;
		await seedConfirmation(new Date(Date.now() + 60_000), 7);
		await expect(submit("stale-resource", confirm)).resolves.toMatchObject({
			outcome: "stale",
		});
		await client`delete from platform.conversation_events where conversation_id = ${conversationId}`;
		await seedConfirmation();
		const decisions = await Promise.all([
			submit("cancelling", cancel),
			submit("confirming", confirm),
		]);
		expect(decisions.map((value) => value.outcome).sort()).toEqual([
			"accepted",
			"stale",
		]);
		expect(await client`select id from platform.outbox_items`).toHaveLength(1);
	});
	it.each(["unknown", "completed"] as const)(
		"recovers a late receipt after the original turn is %s at the Host replay cursor",
		async (status) => {
			await seed();
			await seedSessionSandboxFixture(client, conversationId);
			await seedConfirmation();
			const host = "host-browser-handoff-store";
			await client`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version) values ('personal',${actorId},1,1) on conflict do nothing`;
			await client`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext) values ('personal',${actorId},1,'key',${client.json({ purpose: "personal", subjectId: actorId, keyId: "key", keyVersion: 1 })}) on conflict do nothing`;
			await client`update platform.conversation_executions set last_event_sequence=1, last_runtime_cursor='1',
			model_configuration_revision=1,model_option_id='pi-default',reasoning_level='medium',
			execution_source='web', relay_key_purpose='personal', relay_key_subject_id=${actorId},relay_key_id='key',relay_key_version=1,
			runtime_submit_protocol='v4',original_operation_digest=${"a".repeat(43)},accepted_original_host_session_ref=${host} where execution_id=${executionId}`;
			await client`update platform.conversations set last_conversation_cursor=1 where id=${conversationId}`;
			await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,trace_id,request_id,status,created_at,updated_at)
				values (${"conversation:turn:" + executionId},'conversation',${conversationId},'conversation.turn.submit.v1',
				${client.json({ schemaVersion: 1, conversationId, executionId, turnId, messageId: "original-message", sessionGeneration: 1, modelConfigurationRevision: 1, modelOptionId: "pi-default", reasoningLevel: "medium" })},
				'original-trace','original-request','succeeded',now(),now())`;
			const authorizationRecordId = "original-browser-authorization";
			await client`insert into platform.task_authorization_records (id,execution_id,boundary)
			values (${authorizationRecordId},${executionId},${client.json({
				schemaVersion: 1,
				principal: { kind: "user", id: actorId },
				agentId,
				channelId: "web",
				identityRevision: "identity-1",
				agentAuthorizationRevision: authorizationRevision,
				accessSources: [{ kind: "user", userId: actorId }],
			})})`;
			await client`insert into platform.audit_events (id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,agent_id,details)
			values (${"receipt-audit-" + status},'original-trace','user',${actorId},'task.authorization.accepted','execution',${executionId},'succeeded','original-request',${agentId},${client.json({ authorizationRecordId })})`;
			const confirmationId = "confirmation-browser-handoff-store";
			const { input } = request(
				"approve-once-" + status,
				sideEffect("confirm_side_effect", confirmationId),
			);
			const admitted = await transaction.admit(
				input,
				async (state) => plan(input, state),
				async () => true,
			);
			if (admitted.outcome !== "accepted")
				throw new Error("original confirmation not admitted");
			const itemId = admitted.plan.outbox.id;
			const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
			const eventTransaction = new PostgresConversationEventTransactionV1({
				databaseUrl,
			});
			const events = createConversationEventUseCaseV1({
				transaction: eventTransaction,
			});
			const calls: boolean[] = [];
			let receiptAvailable = false;
			const operation = createBrowserSideEffectOperationAdapterV1({
				events,
				runtime: {
					browserSideEffect: async (request) => {
						calls.push(request.verifyOnly === true);
						return {
							schemaVersion: 3,
							hostSessionRef: request.hostSessionRef,
							executionId: request.executionId,
							actionId: request.binding.actionId,
							operationRef: request.binding.operationRef,
							attemptRef: request.binding.attemptRef,
							outcome: "accepted",
							phase: receiptAvailable ? "completed" : "unknown",
						};
					},
				},
			});
			const claim = () =>
				store.claim({
					schemaVersion: 1,
					itemId,
					workerId: "receipt-worker",
					leaseDurationMs: 30_000,
				});
			const run = async (dispatch: ConversationDispatchClaimV1) => {
				const resolved = await store.readBrowserSideEffectBinding({
					claim: dispatch,
					confirmationId,
				});
				if (!resolved || resolved.event.type !== "browser.side_effect")
					throw new Error("original binding missing");
				const {
					binding,
					requestedAt,
					expiresAt,
					operation: kind,
					targetOrigin,
					redactedTargetSummary,
				} = resolved.event;
				return operation.execute({
					request: {
						schemaVersion: 3,
						requestId: dispatch.requestId,
						traceId: dispatch.traceId,
						principal: { kind: "user", id: actorId },
						channelId: "web",
						agentId,
						conversationId,
						executionId,
						turnId,
						hostSessionRef: host,
						sessionGeneration: 1,
						operation: {
							kind: "execution",
							id: executionId,
							deliveryFence: dispatch.executionDeliveryFence,
							executionDeliveryFence: dispatch.executionDeliveryFence,
						},
						grant: {
							schemaVersion: 2,
							format: "runtime-execution-jws",
							token: "test-token",
						},
						command: "confirm",
						binding,
						confirmation: {
							requestedAt,
							expiresAt,
							operation: kind,
							targetOrigin,
							redactedTargetSummary,
						},
					},
					dispatchLease: {
						schemaVersion: 1,
						itemId: dispatch.itemId,
						leaseOwner: dispatch.leaseOwner,
						deliveryFence: dispatch.deliveryFence,
					},
					attempt: {
						operationRef: binding.operationRef,
						attemptRef: binding.attemptRef,
					},
					previous: resolved.previous,
					occurredAt: resolved.acceptedAt,
					adapterEventKeyPrefix: `browser-command:${itemId}`,
					runtimeCursorPrefix: `browser-command:${itemId}`,
					now: () => new Date().toISOString(),
					signal: AbortSignal.timeout(5000),
				});
			};
			const retry = (claim: ConversationDispatchClaimV1) =>
				store.retry({
					claim,
					retryDelayMs: 0,
					errorCode: "BROWSER_HANDOFF_ACCEPTANCE_UNKNOWN",
					transition: {},
				});
			try {
				const first = await claim();
				if (first.outcome !== "claimed")
					throw new Error("original command not claimed: " + first.outcome);
				await expect(run(first.claim)).rejects.toMatchObject({
					phase: "unknown",
				});
				expect(await retry(first.claim)).toBe(true);
				const [checkpoint] =
					await client`select last_runtime_cursor from platform.conversation_executions where execution_id=${executionId}`;
				expect(checkpoint?.last_runtime_cursor).toBe("1");
				// A historical Worker used the actual local event key as the Host checkpoint.
				await client`update platform.conversation_executions set last_runtime_cursor=(select runtime_cursor from platform.conversation_events
					where execution_id=${executionId} order by sequence desc limit 1) where execution_id=${executionId}`;
				const old = await claim();
				if (old.outcome !== "claimed")
					throw new Error("original delivery unavailable");
				expect(old.claim.runtimeCursor).toBe("1");
				await expect(
					store.readRuntimeState({ claim: old.claim }),
				).resolves.toMatchObject({ runtimeCursor: "1", hostSessionRef: host });
				expect(await retry(old.claim)).toBe(true);
				// The original Turn's own recovery and terminal event advance its fence and Host cursor.
				await client`update platform.conversation_executions set delivery_fence=8 where execution_id=${executionId}`;
				await events.persist({
					schemaVersion: 1,
					conversationId,
					executionId,
					sessionGeneration: 1,
					deliveryFence: 8,
					adapterEventKey: "host-status",
					runtimeCursor: "host:2",
					occurredAt: new Date().toISOString(),
					event: { type: "execution.status", status },
					transition: {
						executionStatus: status,
						conversationStatus: status === "completed" ? "ready" : "active",
					},
				});
				expect(
					(await store.findDispatchable({ limit: 20 })).map(
						(row) => row.itemId,
					),
				).toContain(itemId);
				const interrupted = await claim();
				expect(interrupted.outcome).toBe("claimed");
				if (interrupted.outcome !== "claimed") return;
				expect(interrupted.claim.runtimeCursor).toBe("host:2");
				await expect(
					store.readRuntimeState({ claim: interrupted.claim }),
				).resolves.toMatchObject({
					runtimeCursor: "host:2",
					hostSessionRef: host,
					executionStatus: status,
				});
				await expect(
					store.readBrowserSideEffectBinding({
						claim: { ...interrupted.claim, actorId: "other" },
						confirmationId,
					}),
				).resolves.toBeNull();
				await expect(
					store.readBrowserSideEffectBinding({
						claim: { ...interrupted.claim, hostSessionRef: "other-host" },
						confirmationId,
					}),
				).resolves.toBeNull();
				await expect(
					store.readBrowserSideEffectBinding({
						claim: interrupted.claim,
						confirmationId: "foreign-confirmation",
					}),
				).resolves.toBeNull();
				await expect(run(interrupted.claim)).rejects.toMatchObject({
					phase: "unknown",
				});
				expect(await retry(interrupted.claim)).toBe(true);
				receiptAvailable = true;
				// Exercise actual dispatch parsing and completion with the original Pi model selection.
				const unexpectedHostCall = async (): Promise<never> => {
					throw new Error("Unexpected turn dispatch or polling");
				};
				const dispatch = createConversationDispatchUseCaseV1({
					store,
					events,
					authorization: {
						authorize: async ({ claim }) => ({
							outcome: "allowed",
							authority: {
								schemaVersion: 1,
								agentId,
								actorId,
								channelId: "web",
								conversationId,
								executionId,
								turnId,
								sessionGeneration: claim.sessionGeneration,
								authorizationRevision,
								runtimeGrant: {},
							},
						}),
					},
					runtimeHost: {
						dispatch: unexpectedHostCall,
						recoverStatus: unexpectedHostCall,
						events() {
							throw new Error("Unexpected turn event stream");
						},
					},
					browserHandoff: { invoke: async ({ claim }) => run(claim) },
				});
				await expect(
					dispatch.dispatch({
						schemaVersion: 1,
						itemId,
						workerId: "receipt-worker",
					}),
				).resolves.toMatchObject({ outcome: "already_completed" });
				expect(calls).toEqual([false, true, true]);
				const [result] =
					await client`select status, last_runtime_cursor, last_event_sequence::int from platform.conversation_executions where execution_id=${executionId}`;
				expect(result).toMatchObject({
					status,
					last_runtime_cursor: "host:2",
					last_event_sequence: 7,
				});
				const phases =
					await client`select event_payload->'fact'->>'phase' as phase from platform.conversation_events where execution_id=${executionId}
				and event_type='execution.operation' and event_payload->'fact'->>'operationRef'='operation' and event_payload->'fact'->>'attemptRef'='attempt' order by sequence`;
				expect(phases.map((row) => row.phase)).toEqual([
					"intent",
					"started",
					"unknown",
					"completed",
				]);
			} finally {
				await Promise.all([store.close(), eventTransaction.close()]);
			}
		},
	);
	it("refuses to start an admitted confirmation after the original turn ended", async () => {
		await seed();
		await seedSessionSandboxFixture(client, conversationId);
		await seedConfirmation();
		const { input } = request("unsent", sideEffect("confirm_side_effect"));
		const accepted = await transaction.admit(
			input,
			async (state) => plan(input, state),
			async () => true,
		);
		if (accepted.outcome !== "accepted")
			throw new Error("Original decision missing");
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			await client`update platform.conversation_executions set status='completed' where execution_id=${executionId}`;
			await expect(
				store.claim({
					schemaVersion: 1,
					itemId: accepted.plan.outbox.id,
					workerId: "worker",
					leaseDurationMs: 30_000,
				}),
			).resolves.toEqual({ outcome: "stale" });
			expect(
				await client`select event_id from platform.conversation_events where event_type='execution.operation'`,
			).toHaveLength(0);
		} finally {
			await store.close();
		}
	});
	it("commits one existing outbox/idempotency transaction and replays it", async () => {
		await seed();
		const { request: commandRequest, input } = request();
		const decide = async (state: BrowserHandoffAdmissionStateV1) =>
			plan(input, state);
		const accepted = await transaction.admit(input, decide, async () => true);
		expect(accepted.outcome).toBe("accepted");
		if (accepted.outcome !== "accepted") throw new Error("not accepted");
		const replayed = await transaction.admit(input, decide, async () => true);
		expect(replayed).toEqual({ outcome: "replayed", plan: accepted.plan });
		const [counts] = await client<
			[{ outbox: number; idempotency: number; audit: number }][]
		>`
			select
				(select count(*)::int from platform.outbox_items where operation = 'conversation.browser.handoff.v1') as outbox,
				(select count(*)::int from platform.idempotency_records where command_type = 'browser.handoff') as idempotency,
				(select count(*)::int from platform.conversation_audit_events where action = 'conversation.browser_handoff.accepted') as audit`;
		expect(counts).toEqual({ outbox: 1, idempotency: 1, audit: 1 });
		expect(commandRequest.command.command).toBe("take_over");
	});

	it("rejects a same-key request with a different digest", async () => {
		await seed();
		const first = request();
		await transaction.admit(
			first.input,
			async (state) => plan(first.input, state),
			async () => true,
		);
		const conflicting = request(
			first.request.idempotencyKey,
			command("different-handoff"),
		);
		await expect(
			transaction.admit(
				conflicting.input,
				async (state) => plan(conflicting.input, state),
				async () => true,
			),
		).resolves.toEqual({ outcome: "conflict", reason: "idempotency_conflict" });
	});

	it.each([
		["pause with handoff identity", pause("handoff-browser-handoff-store")],
		["confirm side effect", sideEffect("confirm_side_effect")],
		["reject side effect", sideEffect("reject_side_effect")],
		["cancel side effect", sideEffect("cancel_side_effect")],
	] as const)(
		"commits and replays %s through the same outbox",
		async (_name, commandValue) => {
			await seed();
			if ("confirmationId" in commandValue) {
				await seedSessionSandboxFixture(client, conversationId);
				await seedConfirmation();
			}
			const { input } = request(
				`browser-handoff-${commandValue.command}`,
				commandValue,
			);
			const decide = async (state: BrowserHandoffAdmissionStateV1) =>
				plan(input, state);
			const accepted = await transaction.admit(input, decide, async () => true);
			expect(accepted).toMatchObject({
				outcome: "accepted",
				plan: { command: commandValue },
			});
			const replayed = await transaction.admit(input, decide, async () => true);
			expect(replayed).toEqual({
				outcome: "replayed",
				plan: (accepted as { plan: BrowserHandoffAdmissionPlanV1 }).plan,
			});
			const [counts] = await client<
				[{ outbox: number; idempotency: number }][]
			>`select
				(select count(*)::int from platform.outbox_items where operation = 'conversation.browser.handoff.v1') as outbox,
				(select count(*)::int from platform.idempotency_records where command_type = 'browser.handoff') as idempotency`;
			expect(counts).toEqual({ outbox: 1, idempotency: 1 });
		},
	);

	it("fails closed for an active execution in a ready conversation", async () => {
		await seed("ready");
		const { input } = request();
		await expect(
			transaction.admit(
				input,
				async (state) => plan(input, state),
				async () => true,
			),
		).resolves.toEqual({
			outcome: "unavailable",
			reason: "conversation_unavailable",
		});
	});

	it("fails closed when the active Execution belongs to an older session", async () => {
		await seed();
		await client`
			update platform.conversations
			set session_generation = 2
			where id = ${conversationId}
		`;
		const { input } = request();
		await expect(
			transaction.admit(
				input,
				async (state) => plan(input, state),
				async () => true,
			),
		).resolves.toEqual({
			outcome: "unavailable",
			reason: "conversation_unavailable",
		});
	});
});
