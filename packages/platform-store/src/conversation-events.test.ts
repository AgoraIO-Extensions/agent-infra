import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeSkillEvidenceEventV1 } from "@agent-infra/contracts/runtime";
import {
	ConversationEventError,
	type ConversationEventTransactionPortV1,
	type ConversationEventUseCaseV1,
	type ConversationOperationFactV2,
	createConversationEventUseCaseV1,
	type FileRecordV1,
	parseConversationOperationFactV2,
} from "@agent-infra/platform-core";
import { conversationEventConformanceV1 } from "@agent-infra/platform-core/testing";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GenericAcpRuntimeDriver } from "../../agent-runtime/src/acp-runtime-driver.ts";
import { PiRuntimeDriver } from "../../agent-runtime/src/pi-runtime-driver.ts";
import { agentConfigurationConformanceRecordV1 } from "../../platform-core/src/agent-configuration.conformance.ts";
import {
	normalizedEvent,
	transitionFromEvent,
} from "../../platform-core/src/conversation-dispatch-transition.ts";
import {
	conversationEventWakeChannelV1,
	PostgresCommitWakeupListenerV1,
} from "./commit-wakeups.ts";
import { PostgresConversationEventTransactionV1 } from "./conversation-events.ts";
import { PostgresConversationQueryV1 } from "./conversation-query.ts";
import { migratePlatformDatabase } from "./migrate.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";
import { seedSessionSandboxFixture } from "./session-sandbox.fixture.ts";

type PostgresClient = ReturnType<typeof postgres>;

let client: PostgresClient;
let databaseUrl = "";
let testDatabase: PostgresTestDatabase | undefined;
let nextFixture = 1;
let nextCustomFixture = 1;

const conformanceConversationId = "conversation_event_fixture";
const conformanceExecutionId = "execution_event_fixture";
const eventFailureFunction = "platform.conversation_event_conformance_failure";
const eventFailureTrigger = "conversation_event_conformance_failure";

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("conversation-events");
	databaseUrl = testDatabase.databaseUrl;
	client = postgres(databaseUrl, { max: 10 });
	await migratePlatformDatabase({ databaseUrl });
}, 120_000);

afterAll(async () => {
	await client?.end();
	await testDatabase?.stop();
});

async function seedConformanceConversation(): Promise<void> {
	await client`delete from platform.session_sandbox_allocations where conversation_id = ${conformanceConversationId}`;
	await client`delete from platform.files where conversation_id = ${conformanceConversationId}`;
	await client`
		delete from platform.conversation_events
		where conversation_id = ${conformanceConversationId}
	`;
	await client`
		delete from platform.conversation_executions
		where conversation_id = ${conformanceConversationId}
	`;
	await client`
		delete from platform.conversations where id = ${conformanceConversationId}
	`;
	await client`
		insert into platform.conversations
			(id, agent_id, actor_id, channel_id, status, session_generation,
			 host_session_ref, authorization_revision, last_conversation_cursor,
			 created_at, updated_at)
		values
			(${conformanceConversationId}, 'agent_event_fixture',
			 'actor_event_fixture', 'channel_event_fixture', 'active', 3,
			 null, 'authorization_event_fixture', 0, now(), now())
	`;
	await client`
		insert into platform.conversation_executions
			(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id,
			 status, session_generation, delivery_fence, authorization_revision,
			 created_at, updated_at)
		values
			(${conformanceExecutionId}, ${conformanceConversationId},
			 'agent_event_fixture', 'actor_event_fixture', 'channel_event_fixture',
			 'turn_event_fixture', 'unknown', 3, 5,
			 'authorization_event_fixture', now(), now())
	`;
	await seedSessionSandboxFixture(client, conformanceConversationId);
	const file: FileRecordV1 = {
		fileId: "file_fixture",
		objectRef: "00000000-0000-4000-8000-000000000001",
		kind: "result",
		idempotencyKey: "result_fixture",
		actorId: "actor_event_fixture",
		agentId: "agent_event_fixture",
		channelId: "channel_event_fixture",
		conversationId: conformanceConversationId,
		executionId: conformanceExecutionId,
		messageId: null,
		sessionGeneration: 3,
		status: "available",
		descriptor: {
			name: "fixture.txt",
			mediaType: "text/plain",
			sizeBytes: 16,
			sha256: "0".repeat(64),
		},
		objectVersion: "version_fixture",
		etag: "etag_fixture",
		createdAt: "2026-09-04T00:00:00Z",
		updatedAt: "2026-09-04T00:00:00Z",
		expiresAt: "2026-09-04T01:00:00Z",
		revision: 1,
	};
	await client`insert into platform.files (file_id, actor_id, conversation_id, idempotency_key, record, updated_at)
        values (${file.fileId}, ${file.actorId}, ${file.conversationId}, ${file.idempotencyKey}, ${client.json(file as unknown as Parameters<typeof client.json>[0])}, now())`;
}

async function armEventCommitFailure(): Promise<void> {
	await client.unsafe(`
		create function ${eventFailureFunction}() returns trigger language plpgsql as $$
		begin
			raise exception 'injected conversation event conformance failure';
		end
		$$
	`);
	await client.unsafe(
		`create trigger ${eventFailureTrigger}
			before update on platform.conversation_executions
			for each row execute function ${eventFailureFunction}()`,
	);
}

async function disarmEventCommitFailure(): Promise<void> {
	await client.unsafe(
		`drop trigger if exists ${eventFailureTrigger}
			on platform.conversation_executions`,
	);
	await client.unsafe(`drop function if exists ${eventFailureFunction}()`);
}

conversationEventConformanceV1("PostgreSQL", async () => {
	await seedConformanceConversation();
	let nextEventId = 1;
	let failureCleanupRequired = false;
	let loseNextResponse = false;
	const adapter = new PostgresConversationEventTransactionV1({ databaseUrl });
	const transaction: ConversationEventTransactionPortV1 = {
		async persistEvent(request, decide) {
			try {
				return await adapter.persistEvent(request, decide);
			} finally {
				if (failureCleanupRequired) {
					try {
						await disarmEventCommitFailure();
					} finally {
						failureCleanupRequired = false;
					}
				}
			}
		},
	};
	const inner = createConversationEventUseCaseV1(
		{ transaction },
		{ newId: () => `event_fixture_${nextEventId++}` },
	);
	const events: ConversationEventUseCaseV1 = {
		async persist(command) {
			const decision = await inner.persist(command);
			if (loseNextResponse) {
				loseNextResponse = false;
				throw new Error("Injected response loss");
			}
			return decision;
		},
	};
	return {
		events,
		async failNextCommit() {
			failureCleanupRequired = true;
			await armEventCommitFailure();
		},
		loseNextResponseAfterCommit() {
			loseNextResponse = true;
		},
		async snapshot() {
			const [state] = await client`
				select
					(select count(*)::int from platform.conversation_events
						where conversation_id = ${conformanceConversationId}) as events,
					c.last_conversation_cursor::int as conversation_cursor,
					e.last_event_sequence::int as execution_sequence,
					e.last_runtime_cursor as runtime_cursor
				from platform.conversations c
				join platform.conversation_executions e
					on e.conversation_id = c.id
				where c.id = ${conformanceConversationId}
					and e.execution_id = ${conformanceExecutionId}
			`;
			if (!state) throw new Error("Expected Conversation event fixture state");
			return {
				events: state.events as number,
				conversationCursor: state.conversation_cursor as number,
				executionSequence: state.execution_sequence as number,
				runtimeCursor: state.runtime_cursor as string | null,
			};
		},
		async close() {
			try {
				await disarmEventCommitFailure();
			} finally {
				await adapter.close();
			}
		},
	};
});

async function seedConversation(
	agentId = "agent_event",
	actorId = "actor_event",
	channelId = "channel_event",
	personal = false,
): Promise<{
	readonly conversationId: string;
	readonly executionId: string;
}> {
	const suffix = nextFixture++;
	const conversationId = `conversation_event_${suffix}`;
	const executionId = `execution_event_${suffix}`;
	await client`
		insert into platform.conversations
			(id, agent_id, actor_id, channel_id, status, session_generation,
			 host_session_ref, authorization_revision, last_conversation_cursor,
			 created_at, updated_at)
		values
			(${conversationId}, ${agentId}, ${actorId}, ${channelId}, 'active', 3,
			 null, 'authorization_event', 0, now(), now())
	`;
	await client`
		insert into platform.conversation_executions
			(execution_id, conversation_id, agent_id, actor_id, channel_id, turn_id,
			 status, session_generation, delivery_fence, authorization_revision,
			 created_at, updated_at)
		values
			(${executionId}, ${conversationId}, ${agentId}, ${actorId},
			 ${channelId}, 'turn_event', 'unknown', 3, 5,
			 'authorization_event', now(), now())
	`;
	if (!personal) await seedSessionSandboxFixture(client, conversationId);
	return { conversationId, executionId };
}

function openEvents(eventId: string): {
	readonly events: ConversationEventUseCaseV1;
	readonly close: () => Promise<void>;
} {
	const transaction = new PostgresConversationEventTransactionV1({
		databaseUrl,
	});
	return {
		events: createConversationEventUseCaseV1(
			{ transaction },
			{ newId: () => eventId },
		),
		close: () => transaction.close(),
	};
}

function eventInput(
	conversationId: string,
	executionId: string,
	adapterEventKey = "adapter_event_1",
) {
	return {
		schemaVersion: 1 as const,
		conversationId,
		executionId,
		sessionGeneration: 3,
		deliveryFence: 5,
		adapterEventKey,
		runtimeCursor: `runtime_cursor_${adapterEventKey}`,
		occurredAt: "2026-09-04T00:00:00.000Z",
		event: { type: "text.delta" as const, text: "Hello" },
	};
}

async function operationFixture(withProvenance = true) {
	const ids = await seedConversation();
	const authorizationRecordId = `authorization_${ids.executionId}`;
	await client`
		update platform.conversation_executions
		set model_configuration_revision = 1, model_option_id = 'option-1', reasoning_level = 'medium'
		where execution_id = ${ids.executionId}
	`;
	if (withProvenance) {
		await client`
			insert into platform.task_authorization_records (id, execution_id, boundary)
			values (${authorizationRecordId}, ${ids.executionId}, ${client.json({
				schemaVersion: 1,
				principal: { kind: "user", id: "actor_event" },
				agentId: "agent_event",
				channelId: "channel_event",
				identityRevision: "identity-1",
				agentAuthorizationRevision: "authorization_event",
				accessSources: [{ kind: "user", userId: "actor_event" }],
			})})
		`;
		await client`
			insert into platform.audit_events
				(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
			values (${`acceptance_${ids.executionId}`}, 'trace-original', 'user', 'actor_event', 'task.authorization.accepted', 'execution',
				${ids.executionId}, 'succeeded', 'request-original', 'agent_event', ${client.json({ authorizationRecordId })})
		`;
	}
	const transaction = new PostgresConversationEventTransactionV1({
		databaseUrl,
	});
	let counter = 1;
	const events = createConversationEventUseCaseV1(
		{ transaction },
		{ newId: () => `${ids.executionId}_event_${counter++}` },
	);
	const query = new PostgresConversationQueryV1({ databaseUrl });
	const fact: ConversationOperationFactV2 = {
		kind: "model",
		operationRef: "model-operation-1",
		attemptRef: "attempt-1",
		phase: "intent",
		model: {
			configVersion: "revision-1",
			modelOptionId: "option-1",
			modelId: "model-1",
			reasoningLevel: "medium",
		},
	};
	const command = (
		next: ConversationOperationFactV2 = fact,
		key = "operation-intent",
	) => ({
		...eventInput(ids.conversationId, ids.executionId, key),
		event: {
			type: "execution.operation" as const,
			schemaVersion: 2 as const,
			fact: next,
		},
	});
	const snapshot = async () => {
		const [row] = await client`
			select e.last_event_sequence::int as sequence, e.last_runtime_cursor as runtime_cursor,
				c.last_conversation_cursor::int as conversation_cursor,
				(select count(*)::int from platform.conversation_events where execution_id = e.execution_id) as events,
				(select count(*)::int from platform.audit_events where target_id = e.execution_id and action = 'execution.operation.observed') as audits
			from platform.conversation_executions e join platform.conversations c on c.id = e.conversation_id where e.execution_id = ${ids.executionId}
		`;
		return row;
	};
	return {
		...ids,
		authorizationRecordId,
		fact,
		command,
		events,
		query,
		snapshot,
		close: () => Promise.all([transaction.close(), query.close()]),
	};
}

async function customDefaultOperationFixture() {
	const customFixture = nextCustomFixture++;
	const customAgentId = `custom_agent_event_${customFixture}`;
	const customActorId = `custom_actor_event_${customFixture}`;
	const customChannelId = `custom_channel_event_${customFixture}`;
	const ids = await seedConversation(
		customAgentId,
		customActorId,
		customChannelId,
	);
	const customConfiguration = {
		schemaVersion: 2,
		agentId: customAgentId,
		revision: 7,
		source: {
			kind: "custom",
			imageDigest: `sha256:${"c".repeat(64)}`,
			admissionRevision: "custom-image-policy",
			interactionMode: "platform-adapter",
			connectionEnabled: false,
		},
		modelConfiguration: null,
		environment: [],
		secrets: [],
		channels: [],
		channelRevision: "channels-1",
	};
	await client`
		insert into platform.agents
			(id, current_configuration_revision, created_at, authorization_revision)
		values (${customConfiguration.agentId}, 7, now(), ${`custom-authorization-${customFixture}`})
	`;
	await client`
		insert into platform.agent_configuration_revisions
			(agent_id, revision, runtime_revision, source_reference, created_at, configuration)
		values (${customConfiguration.agentId}, 7, 7, ${customConfiguration.source.imageDigest}, now(), ${client.json(customConfiguration)})
	`;
	await client`
		update platform.session_sandbox_allocations
		set resource_policy = ${client.json({
			configurationRevision: 7,
			workloadRevision: 1,
			managementFence: 1,
			imageDigest: customConfiguration.source.imageDigest,
			resourceConfigurationHash: "resource-hash",
		})}
		where conversation_id = ${ids.conversationId}
	`;
	await client`
		update platform.conversation_executions
		set authorization_revision = ${`custom-authorization-${customFixture}`}
			, runtime_submit_protocol = 'v2', original_operation_digest = ${"c".repeat(43)}
		where execution_id = ${ids.executionId}
	`;
	const authorizationRecordId = `authorization_${ids.executionId}`;
	await client`
		insert into platform.task_authorization_records (id, execution_id, boundary)
		values (${authorizationRecordId}, ${ids.executionId}, ${client.json({
			schemaVersion: 1,
			principal: { kind: "user", id: customActorId },
			agentId: customAgentId,
			channelId: customChannelId,
			identityRevision: "identity-1",
			agentAuthorizationRevision: `custom-authorization-${customFixture}`,
			accessSources: [{ kind: "user", userId: customActorId }],
		})})
	`;
	await client`
		insert into platform.audit_events
			(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
			values (${`acceptance_${ids.executionId}`}, 'trace-custom', 'user', ${customActorId}, 'task.authorization.accepted', 'execution',
			${ids.executionId}, 'succeeded', 'request-custom', ${customAgentId}, ${client.json({ authorizationRecordId })})
	`;
	const transaction = new PostgresConversationEventTransactionV1({
		databaseUrl,
	});
	let counter = 1;
	const events = createConversationEventUseCaseV1(
		{ transaction },
		{ newId: () => `${ids.executionId}_event_${counter++}` },
	);
	const fact: ConversationOperationFactV2 = {
		kind: "model",
		operationRef: "custom-model-operation-1",
		attemptRef: "custom-attempt-1",
		phase: "intent",
		model: {
			configVersion: "custom-runtime-r5",
			modelOptionId: "owner-deepseek-flash",
			modelId: "anthropic_deepseek-flash",
			reasoningLevel: "high",
		},
	};
	const snapshot = async () => {
		const [row] = await client`
			select e.last_event_sequence::int as sequence,
				(select count(*)::int from platform.conversation_events where execution_id = e.execution_id) as events,
				(select count(*)::int from platform.audit_events where target_id = e.execution_id and action = 'execution.operation.observed') as audits
			from platform.conversation_executions e where e.execution_id = ${ids.executionId}
		`;
		return row;
	};
	return {
		...ids,
		agentId: customAgentId,
		actorId: customActorId,
		channelId: customChannelId,
		authorizationRecordId,
		configuration: customConfiguration,
		fact,
		events,
		snapshot,
		close: () => transaction.close(),
	};
}

describe("PostgreSQL actual operation facts and necessary audits", () => {
	it.each(["result-file", "result-file-negative"])(
		"persists the actual Pi %s tool lifecycle without losing the original start (#4377)",
		async (mode) => {
			const fixture = await operationFixture();
			const path = await mkdtemp(join(tmpdir(), "pi-event-store-"));
			const driver = await PiRuntimeDriver.open({
				path,
				configVersion: "revision-1",
				defaultModelOptionId: "option-1",
				defaultReasoningLevel: "medium",
				modelOptions: [
					{
						modelOptionId: "option-1",
						nativeModelId: "configured/model",
						reasoningLevels: ["medium"],
					},
				],
				launch: async () => ({
					command: process.execPath,
					args: [
						fileURLToPath(
							new URL(
								"../../agent-runtime/src/pi-peer.test-support.mjs",
								import.meta.url,
							),
						),
					],
					env: { PI_PEER_MODE: mode },
				}),
			});
			try {
				const [version] = await client`show server_version`;
				expect(version?.server_version).toMatch(/^16\./);
				const accepted = await driver.execute({
					schemaVersion: 2,
					kind: "submit-turn",
					agentId: "agent_event",
					conversationId: fixture.conversationId,
					sessionGeneration: 3,
					executionId: fixture.executionId,
					turnId: "turn_event",
					operationId: "pi-original-operation",
					input: { text: "synthetic prompt", attachments: [] },
					selection: {
						schemaVersion: 1,
						modelOptionId: "option-1",
						reasoningLevel: "medium",
					},
				});
				await vi.waitFor(
					async () =>
						expect(
							await driver.getStatus(
								accepted.nativeSessionRef,
								fixture.executionId,
							),
						).toBe("completed"),
					{ timeout: 10_000 },
				);
				const runtimeEvents = await driver.replayEvents(
					accepted.nativeSessionRef,
					fixture.executionId,
				);
				let terminalToolCount = 0;
				for (const [index, runtimeEvent] of runtimeEvents.entries()) {
					const event = normalizedEvent(
						runtimeEvent.type === "operation"
							? {
									...runtimeEvent,
									payload: parseConversationOperationFactV2(
										runtimeEvent.payload,
									),
								}
							: runtimeEvent,
					);
					const transition = transitionFromEvent(event);
					const command = {
						...eventInput(
							fixture.conversationId,
							fixture.executionId,
							runtimeEvent.cursor,
						),
						runtimeCursor: runtimeEvent.cursor,
						occurredAt: runtimeEvent.occurredAt,
						event,
						...(transition ? { transition } : {}),
					};
					await expect(
						fixture.events.persist(command).catch(() => {
							throw new Error(
								`PI_EVENT_PERSIST_FAILED:${index + 1}:${event.type}${event.type === "execution.operation" ? `:${event.fact.kind}:${event.fact.phase}` : ""}`,
							);
						}),
						`${index + 1}:${event.type}${event.type === "execution.operation" ? `:${event.fact.kind}:${event.fact.phase}` : ""}`,
					).resolves.toMatchObject({
						outcome: "accepted",
						event: { sequence: index + 1 },
					});
					await expect(fixture.events.persist(command)).resolves.toMatchObject({
						outcome: "replayed",
						event: { sequence: index + 1 },
					});
					if (
						event.type === "execution.operation" &&
						event.fact.kind === "tool" &&
						["completed", "failed"].includes(event.fact.phase)
					)
						terminalToolCount++;
				}
				expect(terminalToolCount).toBeGreaterThan(0);
				const [execution] =
					await client`select status, last_runtime_cursor from platform.conversation_executions where execution_id = ${fixture.executionId}`;
				expect(execution).toEqual({
					status: "completed",
					last_runtime_cursor: runtimeEvents.at(-1)?.cursor,
				});
			} finally {
				await driver.close();
				await fixture.close();
				await rm(path, { recursive: true, force: true });
			}
		},
		15_000,
	);
	it("persists a custom Runtime default-model fact without inventing Platform selection", async () => {
		const fixture = await customDefaultOperationFixture();
		const path = await mkdtemp(join(tmpdir(), "custom-acp-store-"));
		const driver = await GenericAcpRuntimeDriver.open({
			path,
			configVersion: "custom-runtime-r5",
			defaultModelOptionId: "custom-primary",
			defaultReasoningLevel: "high",
			modelOptions: [
				{
					modelOptionId: "custom-primary",
					nativeModelId: "fixture/custom-model",
					reasoningLevels: ["high"],
				},
			],
			launch: async () => ({
				command: process.execPath,
				args: [
					fileURLToPath(
						new URL(
							"../../agent-runtime/src/acp-peer.test-support.mjs",
							import.meta.url,
						),
					),
				],
				env: { ACP_TEST_MODE: "custom-acp", NATIVE_PEER_KEEP_ALIVE: "true" },
			}),
		});
		try {
			// The current Agent may advance; original Runtime events remain tied to
			// the Sandbox's prepared revision, not that newer configuration.
			const laterConfiguration = {
				...fixture.configuration,
				revision: 8,
				source: {
					...fixture.configuration.source,
					imageDigest: `sha256:${"d".repeat(64)}`,
				},
			};
			await client`insert into platform.agent_configuration_revisions
				(agent_id, revision, runtime_revision, source_reference, created_at, configuration)
				values (${fixture.agentId}, 8, 8, ${laterConfiguration.source.imageDigest}, now(), ${client.json(laterConfiguration)})`;
			await client`update platform.agents set current_configuration_revision=8 where id=${fixture.agentId}`;
			const accepted = await driver.execute({
				schemaVersion: 2,
				kind: "submit-turn",
				agentId: fixture.agentId,
				conversationId: fixture.conversationId,
				sessionGeneration: 3,
				executionId: fixture.executionId,
				turnId: "turn_event",
				operationId: "custom-operation",
				input: { text: "controlled fixture prompt", attachments: [] },
				selection: {
					schemaVersion: 1,
					modelOptionId: "custom-primary",
					reasoningLevel: "high",
				},
			});
			await vi.waitFor(async () =>
				expect(
					await driver.getStatus(
						accepted.nativeSessionRef,
						fixture.executionId,
					),
				).toBe("completed"),
			);
			const runtimeEvents = await driver.replayEvents(
				accepted.nativeSessionRef,
				fixture.executionId,
			);
			const commands = runtimeEvents.map((runtimeEvent) => {
				const event = normalizedEvent(
					runtimeEvent.type === "operation"
						? {
								...runtimeEvent,
								payload: parseConversationOperationFactV2(runtimeEvent.payload),
							}
						: runtimeEvent,
				);
				const transition = transitionFromEvent(event);
				return {
					...eventInput(
						fixture.conversationId,
						fixture.executionId,
						runtimeEvent.cursor,
					),
					runtimeCursor: runtimeEvent.cursor,
					occurredAt: runtimeEvent.occurredAt,
					event,
					...(transition ? { transition } : {}),
				};
			});
			for (const [index, command] of commands.entries()) {
				await expect(fixture.events.persist(command)).resolves.toMatchObject({
					outcome: "accepted",
					event: { sequence: index + 1 },
				});
			}
			const [completedModelEvent] = await client`
				select source, runtime_cursor, event_payload
				from platform.conversation_events
				where execution_id = ${fixture.executionId}
					and event_type = 'execution.operation'
					and event_payload->'fact'->>'kind' = 'model'
					and event_payload->'fact'->>'phase' = 'completed'
				order by sequence desc limit 1
			`;
			expect(completedModelEvent).toMatchObject({
				source: "runtime",
				runtime_cursor: expect.any(String),
				event_payload: {
					type: "execution.operation",
					fact: {
						kind: "model",
						phase: "completed",
						model: { modelOptionId: "custom-primary" },
					},
				},
			});
			const [completedModelAudit] = await client`
				select details
				from platform.audit_events
				where target_id = ${fixture.executionId}
					and action = 'execution.operation.observed'
					and details->'fact'->>'phase' = 'completed'
				order by occurred_at desc limit 1
			`;
			expect(completedModelAudit?.details).toMatchObject({
				executor: "platform_worker",
				fact: {
					kind: "model",
					model: { modelOptionId: "custom-primary" },
				},
			});
			expect(await fixture.snapshot()).toMatchObject({
				events: commands.length,
				audits: 3,
				sequence: commands.length,
			});
			const [execution] = await client`
				select status, model_option_id, reasoning_level, last_runtime_cursor
				from platform.conversation_executions where execution_id = ${fixture.executionId}
			`;
			expect(execution).toEqual({
				status: "completed",
				model_option_id: null,
				reasoning_level: null,
				last_runtime_cursor: runtimeEvents.at(-1)?.cursor,
			});
			const query = new PostgresConversationQueryV1({ databaseUrl });
			try {
				const history = await query.get(
					{ actorId: fixture.actorId, channelId: fixture.channelId },
					fixture.conversationId,
				);
				expect(history).toBeDefined();
				expect(JSON.stringify(history)).toContain(
					"controlled custom ACP result 1",
				);
			} finally {
				await query.close();
			}
			const recovered = openEvents(`${fixture.executionId}-recovery`);
			try {
				for (const command of commands)
					await expect(
						recovered.events.persist(command),
					).resolves.toMatchObject({ outcome: "replayed" });
				expect(await fixture.snapshot()).toMatchObject({
					events: commands.length,
					audits: 3,
					sequence: commands.length,
				});
			} finally {
				await recovered.close();
			}
		} finally {
			await driver.close();
			await rm(path, { recursive: true, force: true });
			await fixture.close();
		}
	});

	it("rejects a model fact when the execution has no selection and no trusted custom source", async () => {
		const fixture = await operationFixture();
		try {
			await client`
				update platform.conversation_executions
				set model_configuration_revision = null, model_option_id = null, reasoning_level = null
				where execution_id = ${fixture.executionId}
			`;
			await expect(
				fixture.events.persist(fixture.command()),
			).rejects.toMatchObject({
				code: "unavailable",
			});
			expect(await fixture.snapshot()).toMatchObject({
				events: 0,
				audits: 0,
				sequence: 0,
			});
		} finally {
			await fixture.close();
		}
	});

	it.each(["model", "reasoning"])(
		"rejects custom explicit %s selection drift",
		async (field) => {
			const fixture = await customDefaultOperationFixture();
			try {
				await client`
				update platform.conversation_executions
				set model_configuration_revision = 7,
					model_option_id = ${field === "model" ? "explicit-option" : "owner-deepseek-flash"},
					reasoning_level = ${field === "reasoning" ? "medium" : "high"}
				where execution_id = ${fixture.executionId}
			`;
				await expect(
					fixture.events.persist({
						...eventInput(
							fixture.conversationId,
							fixture.executionId,
							"custom-explicit-mismatch",
						),
						event: {
							type: "execution.operation",
							schemaVersion: 2,
							fact: fixture.fact,
						},
					}),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toMatchObject({
					events: 0,
					audits: 0,
					sequence: 0,
				});
			} finally {
				await fixture.close();
			}
		},
	);

	it.each([
		"missing revision",
		"image mismatch",
		"invalid configuration",
		"unbound protocol",
		"standard source",
		"self-managed source",
	])(
		"rejects custom default-model facts with %s without advancing events or audits",
		async (failure) => {
			const fixture = await customDefaultOperationFixture();
			try {
				if (failure === "missing revision")
					await client`update platform.session_sandbox_allocations
						set resource_policy=jsonb_set(resource_policy,'{configurationRevision}','8')
						where conversation_id=${fixture.conversationId}`;
				if (failure === "image mismatch")
					await client`update platform.session_sandbox_allocations
						set resource_policy=jsonb_set(resource_policy,'{imageDigest}',${JSON.stringify(`sha256:${"d".repeat(64)}`)}::jsonb)
						where conversation_id=${fixture.conversationId}`;
				if (failure === "invalid configuration")
					await client`update platform.agent_configuration_revisions
						set configuration=jsonb_set(configuration,'{source,admissionRevision}','null')
						where agent_id=${fixture.agentId} and revision=7`;
				if (failure === "unbound protocol")
					await client`update platform.conversation_executions
						set runtime_submit_protocol=null,original_operation_digest=null
						where execution_id=${fixture.executionId}`;
				if (failure === "standard source") {
					const standard = {
						...structuredClone(agentConfigurationConformanceRecordV1),
						agentId: fixture.agentId,
						source: {
							...structuredClone(agentConfigurationConformanceRecordV1.source),
							imageDigest: fixture.configuration.source.imageDigest,
						},
					};
					await client`update platform.agent_configuration_revisions
					set configuration=${client.json(standard as unknown as Parameters<typeof client.json>[0])}
						where agent_id=${fixture.agentId} and revision=7`;
				}
				if (failure === "self-managed source")
					await client`update platform.agent_configuration_revisions
						set configuration=jsonb_set(configuration,'{source}',${client.json({
							...fixture.configuration.source,
							interactionMode: "self-managed",
							identityResponsibility: "self-managed",
						})}::jsonb)
						where agent_id=${fixture.agentId} and revision=7`;
				await expect(
					fixture.events.persist({
						...eventInput(
							fixture.conversationId,
							fixture.executionId,
							"invalid-default",
						),
						event: {
							type: "execution.operation",
							schemaVersion: 2,
							fact: fixture.fact,
						},
					}),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toMatchObject({
					sequence: 0,
					audits: 0,
					events: 0,
				});
			} finally {
				await fixture.close();
			}
		},
	);

	it.each(["principal", "agent", "session", "fence"])(
		"does not use custom default-model handling to bypass %s binding",
		async (binding) => {
			const fixture = await customDefaultOperationFixture();
			try {
				if (binding === "principal" || binding === "agent") {
					const change =
						binding === "principal"
							? {
									principal: { kind: "user", id: "other-actor" },
									accessSources: [{ kind: "user", userId: "other-actor" }],
								}
							: { agentId: "another-agent" };
					await client`update platform.task_authorization_records
						set boundary=boundary || ${client.json(change)}::jsonb where id=${fixture.authorizationRecordId}`;
				}
				const command = {
					...eventInput(
						fixture.conversationId,
						fixture.executionId,
						"wrong-binding",
					),
					...(binding === "session" ? { sessionGeneration: 2 } : {}),
					...(binding === "fence" ? { deliveryFence: 4 } : {}),
					event: {
						type: "execution.operation" as const,
						schemaVersion: 2 as const,
						fact: fixture.fact,
					},
				};
				if (binding === "session" || binding === "fence")
					await expect(fixture.events.persist(command)).resolves.toMatchObject({
						outcome: "stale",
					});
				else
					await expect(fixture.events.persist(command)).rejects.toMatchObject({
						code: "unavailable",
					});
				expect(await fixture.snapshot()).toMatchObject({
					sequence: 0,
					audits: 0,
					events: 0,
				});
			} finally {
				await fixture.close();
			}
		},
	);

	it("rejects reuse of an older attempt after intervening completed attempts without changing events or audits", async () => {
		const fixture = await operationFixture();
		try {
			for (const attemptRef of ["attempt-1", "attempt-2"]) {
				const intent = { ...fixture.fact, attemptRef };
				const started = {
					...intent,
					phase: "started" as const,
					startedAt: "2026-09-04T00:00:00.000Z",
				};
				const completed = {
					...started,
					phase: "completed" as const,
					finishedAt: "2026-09-04T00:00:01.000Z",
					durationMs: 1_000,
				};
				for (const fact of [intent, started, completed]) {
					await expect(
						fixture.events.persist(
							fixture.command(fact, `${attemptRef}-${fact.phase}`),
						),
					).resolves.toMatchObject({ outcome: "accepted" });
				}
			}
			const before = await fixture.snapshot();
			expect(before).toMatchObject({ sequence: 6, events: 6, audits: 6 });
			await expect(
				fixture.events.persist(
					fixture.command(fixture.fact, "reuse-attempt-1"),
				),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await fixture.snapshot()).toEqual(before);
			await expect(
				fixture.events.persist(
					fixture.command(
						{ ...fixture.fact, operationRef: "another-operation" },
						"reuse-attempt-1-another-operation",
					),
				),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await fixture.snapshot()).toEqual(before);
			const next = fixture.command(
				{ ...fixture.fact, attemptRef: "attempt-3" },
				"fresh-attempt-3",
			);
			await expect(fixture.events.persist(next)).resolves.toMatchObject({
				outcome: "accepted",
			});
			const accepted = await fixture.snapshot();
			expect(accepted).toMatchObject({ sequence: 7, events: 7, audits: 7 });
			await expect(fixture.events.persist(next)).resolves.toMatchObject({
				outcome: "replayed",
			});
			expect(await fixture.snapshot()).toEqual(accepted);
		} finally {
			await fixture.close();
		}
	});

	async function connectionFixture() {
		const fixture = await operationFixture();
		const intent = {
			kind: "tool",
			phase: "intent",
			toolId: "connection.github.create_pr",
			operationRef: "connection-operation-1",
			attemptRef: "connection-attempt-1",
			connection: {
				serviceRef: "connection-primary",
				verification: "unverified",
				reason: "receipt_missing",
			},
		} as const;
		const started = {
			...intent,
			phase: "started",
			startedAt: "2026-09-04T00:00:00.000Z",
		} as const;
		const completed = {
			...started,
			phase: "completed",
			finishedAt: "2026-09-04T00:00:01.000Z",
			durationMs: 1_000,
			resultRef: "result-1",
			connection: {
				...intent.connection,
				callRef: "call-1",
				reason: "record_unavailable",
			},
		} as const;
		const verified = {
			...completed,
			connection: {
				serviceRef: "connection-primary",
				verification: "verified",
				callRef: "call-1",
			},
		} as const;
		for (const fact of [intent, started, completed])
			await fixture.events.persist(
				fixture.command(fact, `connection-${fact.phase}`),
			);
		return { ...fixture, completed, verified };
	}

	it("persists late Connection verification once and preserves one original tool outcome in history", async () => {
		const fixture = await connectionFixture();
		try {
			const before = await fixture.query.get(
				{ actorId: "actor_event", channelId: "channel_event" },
				fixture.conversationId,
			);
			const command = {
				...fixture.command(fixture.verified, "connection-verified"),
				operationMetadataOnly: true as const,
			};
			const results = await Promise.all([
				fixture.events.persist(command),
				fixture.events.persist(command),
			]);
			expect(results.map((result) => result.outcome).sort()).toEqual([
				"accepted",
				"replayed",
			]);
			expect(await fixture.snapshot()).toMatchObject({
				sequence: 4,
				conversation_cursor: 4,
				events: 4,
				audits: 4,
				runtime_cursor: "runtime_cursor_connection-verified",
			});
			const history = await fixture.query.get(
				{ actorId: "actor_event", channelId: "channel_event" },
				fixture.conversationId,
			);
			expect(history?.events.slice(0, 3)).toEqual(before?.events);
			expect(history?.events[3]).toMatchObject({
				eventSchemaVersion: 2,
				eventPayload: command.event.fact,
			});
			// A metadata event replaces the view of its attempt; it is not a new execution.
			const outcomes = new Map<string, ConversationOperationFactV2>();
			for (const event of history?.events ?? []) {
				const payload = event.eventPayload as ConversationOperationFactV2;
				outcomes.set(
					`${event.executionId}:${payload.operationRef}:${payload.attemptRef}`,
					payload,
				);
			}
			expect([...outcomes.values()]).toEqual([fixture.verified]);
			expect(
				[...outcomes.values()].filter((fact) => fact.phase === "completed"),
			).toHaveLength(1);
			expect(
				[...outcomes.values()].reduce(
					(sum, fact) => sum + (fact.durationMs ?? 0),
					0,
				),
			).toBe(1_000);
			const [audit] =
				await client`select actor_type, actor_id, agent_id, details from platform.audit_events where target_id = ${fixture.executionId} and details ->> 'fact' is not null order by occurred_at desc, id desc limit 1`;
			expect(audit).toMatchObject({
				actor_type: "user",
				actor_id: "actor_event",
				agent_id: "agent_event",
				details: { fact: fixture.verified },
			});
			await expect(
				fixture.query.get(
					{ actorId: "another-user", channelId: "channel_event" },
					fixture.conversationId,
				),
			).resolves.toBeUndefined();
		} finally {
			await fixture.close();
		}
	});

	it("rejects a post-terminal evidence update that completes or restarts an original tool attempt", async () => {
		const fixture = await connectionFixture();
		try {
			const before = await fixture.snapshot();
			for (const fact of [
				{ ...fixture.verified, phase: "failed" as const },
				{ ...fixture.verified, durationMs: 2000 },
				{ ...fixture.fact, phase: "intent" as const },
			]) {
				await expect(
					fixture.events.persist({
						...fixture.command(fact, "post-terminal-invalid"),
						operationMetadataOnly: true,
					}),
				).rejects.toThrow();
				expect(await fixture.snapshot()).toEqual(before);
			}
		} finally {
			await fixture.close();
		}
	});

	it("rejects Connection rebinding, downgrade and changed terminal metadata without advancing cursors", async () => {
		const fixture = await connectionFixture();
		try {
			await fixture.events.persist(
				fixture.command(fixture.verified, "connection-verified"),
			);
			const before = await fixture.snapshot();
			const changes = [
				{
					connection: {
						...fixture.verified.connection,
						serviceRef: "other-service",
					},
				},
				{
					connection: { ...fixture.verified.connection, callRef: "other-call" },
				},
				{ connection: fixture.completed.connection },
				{ connection: undefined },
				{ operationRef: "other-operation" },
				{ attemptRef: "other-attempt" },
				{ phase: "failed" },
				{ durationMs: 2_000 },
				{ finishedAt: "2026-09-04T00:00:02.000Z" },
				{ resultRef: "another-result" },
				{},
			];
			for (const [i, change] of changes.entries()) {
				await expect(
					fixture.events.persist(
						fixture.command(
							{ ...fixture.verified, ...change } as ConversationOperationFactV2,
							`invalid-association-${i}`,
						),
					),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toEqual(before);
			}
			const other = await operationFixture();
			try {
				await expect(
					other.events.persist(
						other.command(fixture.verified, "foreign-terminal-evidence"),
					),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await other.snapshot()).toMatchObject({
					events: 0,
					audits: 0,
					sequence: 0,
				});
			} finally {
				await other.close();
			}
		} finally {
			await fixture.close();
		}
	});

	it("rolls back a Connection metadata update and its audit before a safe retry", async () => {
		const fixture = await connectionFixture();
		try {
			const before = await fixture.snapshot();
			const command = fixture.command(fixture.verified, "connection-verified");
			await armEventCommitFailure();
			try {
				await expect(fixture.events.persist(command)).rejects.toMatchObject({
					code: "unavailable",
				});
				expect(await fixture.snapshot()).toEqual(before);
			} finally {
				await disarmEventCommitFailure();
			}
			await expect(fixture.events.persist(command)).resolves.toMatchObject({
				outcome: "accepted",
				event: { sequence: 4 },
			});
			expect(await fixture.snapshot()).toMatchObject({
				events: 4,
				audits: 4,
				sequence: 4,
			});
		} finally {
			await fixture.close();
		}
	});

	it("commits mixed versions, original actor audit and cursors once, then replays after lease changes", async () => {
		const fixture = await operationFixture();
		const scope = { actorId: "actor_event", channelId: "channel_event" };
		try {
			const text = await fixture.events.persist(
				eventInput(
					fixture.conversationId,
					fixture.executionId,
					"text-before-operation",
				),
			);
			await fixture.events.persist(fixture.command());
			const started = {
				...fixture.fact,
				phase: "started" as const,
				startedAt: "2026-09-04T00:00:00.000Z",
			};
			await fixture.events.persist(
				fixture.command(started, "operation-started"),
			);
			const completed = {
				...started,
				phase: "completed" as const,
				finishedAt: "2026-09-04T00:00:01.000Z",
				durationMs: 1_000,
			};
			const result = await fixture.events.persist(
				fixture.command(completed, "operation-completed"),
			);
			expect(result).toMatchObject({
				outcome: "accepted",
				event: { sequence: 4, conversationCursor: 4 },
			});
			await expect(
				fixture.events.persist({
					...fixture.command(completed, "operation-completed"),
					deliveryFence: 1,
				}),
			).resolves.toMatchObject({
				outcome: "replayed",
				event: { sequence: 4, conversationCursor: 4 },
			});
			expect(await fixture.snapshot()).toMatchObject({
				sequence: 4,
				conversation_cursor: 4,
				events: 4,
				audits: 3,
				runtime_cursor: "runtime_cursor_operation-completed",
			});
			const audits =
				await client`select actor_type, actor_id, agent_id, trace_id, request_id, details from platform.audit_events where target_id = ${fixture.executionId} and action = 'execution.operation.observed' order by details ->> 'eventId'`;
			expect(audits).toHaveLength(3);
			expect(
				audits.every(
					(audit) =>
						audit.actor_type === "user" &&
						audit.actor_id === "actor_event" &&
						audit.agent_id === "agent_event" &&
						audit.trace_id === "trace-original" &&
						audit.request_id === "request-original" &&
						audit.details.executor === "platform_worker",
				),
			).toBe(true);
			const history = await fixture.query.get(scope, fixture.conversationId);
			expect(history?.events[0]).not.toHaveProperty("eventSchemaVersion");
			expect(history?.events[1]).toMatchObject({
				eventSchemaVersion: 2,
				eventPayload: fixture.command().event.fact,
			});
			if (text.outcome === "stale") throw new Error("Expected stored text");
			const replay = await fixture.query.replay(scope, fixture.conversationId, {
				kind: "last-event-id",
				value: text.event.eventId,
			});
			expect(replay).toMatchObject({
				outcome: "events",
				events: [
					{ eventSchemaVersion: 2 },
					{ eventSchemaVersion: 2 },
					{ eventSchemaVersion: 2 },
				],
			});
			await expect(
				fixture.query.getExecution(
					{ ...scope, actorId: "owner-other-user" },
					fixture.conversationId,
					fixture.executionId,
				),
			).resolves.toBeUndefined();
		} finally {
			await fixture.close();
		}
	});

	it("rolls back the event, audit and every cursor if audit persistence fails, then retries the same operation", async () => {
		const fixture = await operationFixture();
		try {
			await client.unsafe(
				`create function platform.operation_audit_test_failure() returns trigger language plpgsql as $$ begin if NEW.action = 'execution.operation.observed' then raise exception 'injected audit persistence failure'; end if; return NEW; end $$`,
			);
			await client.unsafe(
				"create trigger operation_audit_test_failure before insert on platform.audit_events for each row execute function platform.operation_audit_test_failure()",
			);
			try {
				await expect(
					fixture.events.persist(fixture.command()),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toMatchObject({
					sequence: 0,
					conversation_cursor: 0,
					events: 0,
					audits: 0,
					runtime_cursor: null,
				});
			} finally {
				await client.unsafe(
					"drop trigger operation_audit_test_failure on platform.audit_events",
				);
				await client.unsafe(
					"drop function platform.operation_audit_test_failure()",
				);
			}
			await expect(
				fixture.events.persist(fixture.command()),
			).resolves.toMatchObject({ outcome: "accepted", event: { sequence: 1 } });
			expect(await fixture.snapshot()).toMatchObject({ events: 1, audits: 1 });
			const started = {
				...fixture.fact,
				phase: "started" as const,
				startedAt: "2026-09-04T00:00:00.000Z",
			};
			await armEventCommitFailure();
			try {
				await expect(
					fixture.events.persist(fixture.command(started, "after-audit-write")),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toMatchObject({
					events: 1,
					audits: 1,
					sequence: 1,
					conversation_cursor: 1,
					runtime_cursor: "runtime_cursor_operation-intent",
				});
			} finally {
				await disarmEventCommitFailure();
			}
			await expect(
				fixture.events.persist(fixture.command(started, "after-audit-write")),
			).resolves.toMatchObject({ outcome: "accepted", event: { sequence: 2 } });
			expect(await fixture.snapshot()).toMatchObject({
				events: 2,
				audits: 2,
				sequence: 2,
			});
		} finally {
			await fixture.close();
		}
	});

	it("denies missing identity provenance and bound model selection changes without acknowledgement", async () => {
		for (const withProvenance of [false, true]) {
			const fixture = await operationFixture(withProvenance);
			try {
				const fact =
					withProvenance && fixture.fact.kind === "model"
						? {
								...fixture.fact,
								model: {
									...fixture.fact.model,
									modelOptionId: "different-model-option",
								},
							}
						: fixture.fact;
				await expect(
					fixture.events.persist(fixture.command(fact)),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toMatchObject({
					sequence: 0,
					conversation_cursor: 0,
					events: 0,
					audits: 0,
					runtime_cursor: null,
				});
			} finally {
				await fixture.close();
			}
		}
	});

	it("rejects phase replays under a new key and missing necessary audit on an existing event", async () => {
		const fixture = await operationFixture();
		try {
			const accepted = await fixture.events.persist(fixture.command());
			await expect(
				fixture.events.persist(
					fixture.command(fixture.fact, "forged-retry-key"),
				),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await fixture.snapshot()).toMatchObject({
				events: 1,
				audits: 1,
				sequence: 1,
			});
			if (accepted.outcome === "stale")
				throw new Error("Expected accepted fact");
			await client`delete from platform.audit_events where id = ${`operation-observed:${accepted.event.eventId}`}`;
			await expect(
				fixture.events.persist(fixture.command()),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(await fixture.snapshot()).toMatchObject({
				events: 1,
				audits: 0,
				sequence: 1,
			});
		} finally {
			await fixture.close();
		}
	});

	it("does not borrow another principal, Agent or channel's authorization provenance", async () => {
		for (const change of [
			{
				principal: { kind: "user", id: "another-user" },
				accessSources: [{ kind: "user", userId: "another-user" }],
			},
			{ agentId: "another-agent" },
			{ channelId: "another-channel" },
		]) {
			const fixture = await operationFixture();
			try {
				await client`update platform.task_authorization_records set boundary = boundary || ${client.json(change)}::jsonb where id = ${fixture.authorizationRecordId}`;
				await expect(
					fixture.events.persist(fixture.command()),
				).rejects.toMatchObject({ code: "unavailable" });
				expect(await fixture.snapshot()).toMatchObject({
					events: 0,
					audits: 0,
					sequence: 0,
				});
			} finally {
				await fixture.close();
			}
		}
	});

	it("rejects corrupted operation history instead of returning an empty or downgraded V1 history", async () => {
		const fixture = await operationFixture();
		try {
			await fixture.events.persist(fixture.command());
			await client`update platform.conversation_events set event_payload = event_payload || '{"schemaVersion":1}'::jsonb where execution_id = ${fixture.executionId}`;
			await expect(
				fixture.query.get(
					{ actorId: "actor_event", channelId: "channel_event" },
					fixture.conversationId,
				),
			).rejects.toMatchObject({ code: "unavailable" });
		} finally {
			await fixture.close();
		}
	});
});

it("persists a browser confirmation only for its original actor, Session and Execution", async () => {
	const { conversationId, executionId } = await seedConversation();
	const opened = openEvents(`${executionId}-confirmation`);
	const query = new PostgresConversationQueryV1({ databaseUrl });
	const event = {
		type: "browser.side_effect" as const,
		confirmationId: "confirmation-1",
		status: "pending" as const,
		requestedAt: "2026-10-14T00:00:00.000Z",
		expiresAt: "2026-10-14T00:05:00.000Z",
		operation: "click",
		targetOrigin: "https://example.test",
		redactedTargetSummary: "提交表单",
		binding: {
			subjectId: "actor_event",
			agentId: "agent_event",
			conversationId,
			executionId,
			sessionGeneration: 3,
			resourceFence: 1,
			workloadRevision: 1,
			imageDigest: `sha256:${"a".repeat(64)}`,
			capabilityVersion: 1,
			capabilityRevision: 1,
			pageRevision: 2,
			actionId: "action-1",
			confirmationId: "confirmation-1",
			operationRef: "operation-1",
			attemptRef: "attempt-1",
		},
	};
	try {
		const command = eventInput(conversationId, executionId);
		await expect(
			opened.events.persist({ ...command, event }),
		).resolves.toMatchObject({ outcome: "accepted" });
		for (const changed of [
			{ subjectId: "other" },
			{ agentId: "other" },
			{ conversationId: "other" },
			{ executionId: "other" },
			{ sessionGeneration: 4 },
			{ resourceFence: 6 },
		]) {
			await expect(
				opened.events.persist({
					...eventInput(conversationId, executionId, "foreign_confirmation"),
					event: { ...event, binding: { ...event.binding, ...changed } },
				}),
			).rejects.toThrow();
		}
		const owner = { actorId: "actor_event", channelId: "channel_event" };
		await expect(
			query.getExecution(owner, conversationId, executionId),
		).resolves.toMatchObject({
			events: [{ eventType: "browser.side_effect", eventPayload: event }],
		});
		await expect(
			query.replay(owner, conversationId, undefined),
		).resolves.toMatchObject({
			outcome: "events",
			events: [{ eventType: "browser.side_effect", eventPayload: event }],
		});
		await expect(
			query.getExecution(
				{ ...owner, actorId: "other" },
				conversationId,
				executionId,
			),
		).resolves.toBeUndefined();
	} finally {
		await query.close();
		await opened.close();
	}
});

describe("PostgreSQL reasoning deltas (#2979)", () => {
	it("stores reasoning as Runtime content readable only by the original actor and channel", async () => {
		const { conversationId, executionId } = await seedConversation();
		const opened = openEvents(`${executionId}_reasoning`);
		const query = new PostgresConversationQueryV1({ databaseUrl });
		const reasoning = {
			type: "reasoning.delta" as const,
			kind: "raw" as const,
			text: "Synthetic thought",
		};
		try {
			const decision = await opened.events.persist({
				...eventInput(conversationId, executionId, "reasoning_1"),
				event: reasoning,
			});
			expect(decision.outcome).toBe("accepted");
			expect(
				await client`
					select event_type, event_payload, source, runtime_cursor
					from platform.conversation_events where execution_id = ${executionId}
				`,
			).toEqual([
				{
					event_type: "reasoning.delta",
					event_payload: reasoning,
					source: "runtime",
					runtime_cursor: "runtime_cursor_reasoning_1",
				},
			]);
			const owner = { actorId: "actor_event", channelId: "channel_event" };
			const detail = await query.get(owner, conversationId);
			expect(
				detail?.events.map(({ eventType, eventPayload }) => ({
					eventType,
					eventPayload,
				})),
			).toEqual([{ eventType: "reasoning.delta", eventPayload: reasoning }]);
			expect(
				(await query.getExecution(owner, conversationId, executionId))?.events,
			).toHaveLength(1);
			expect(
				await query.replay(owner, conversationId, undefined),
			).toMatchObject({
				outcome: "events",
				events: [{ eventType: "reasoning.delta" }],
			});
			// 其他用户或其他渠道读不到含思考过程的会话，也无法探知它是否存在。
			for (const denied of [
				{ actorId: "actor_other", channelId: "channel_event" },
				{ actorId: "actor_event", channelId: "channel_other" },
			]) {
				await expect(
					query.get(denied, conversationId),
				).resolves.toBeUndefined();
				await expect(
					query.getExecution(denied, conversationId, executionId),
				).resolves.toBeUndefined();
				await expect(
					query.replay(denied, conversationId, undefined),
				).resolves.toBeUndefined();
			}
		} finally {
			await query.close();
			await opened.close();
		}
	});

	it.each([
		{ kind: "encrypted", text: "opaque" },
		{ kind: "raw", text: "" },
		{ kind: "raw", text: "x".repeat(65_537) },
	])(
		"rejects a malformed reasoning delta without advancing cursors: %j",
		async (change) => {
			const { conversationId, executionId } = await seedConversation();
			const opened = openEvents(`${executionId}_reasoning_invalid`);
			try {
				await expect(
					opened.events.persist({
						...eventInput(conversationId, executionId, "reasoning_invalid"),
						event: { type: "reasoning.delta", ...change } as never,
					}),
				).rejects.toMatchObject({ code: "invalid_input" });
				const [row] = await client`
				select
					(select count(*)::int from platform.conversation_events
						where execution_id = ${executionId}) as events,
					c.last_conversation_cursor::int as conversation_cursor
				from platform.conversations c where c.id = ${conversationId}
			`;
				expect(row).toEqual({ events: 0, conversation_cursor: 0 });
			} finally {
				await opened.close();
			}
		},
	);
});

describe("PostgreSQL batched delta persistence (#3378)", () => {
	function openBatchEvents() {
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		let id = 0;
		return {
			events: createConversationEventUseCaseV1(
				{ transaction },
				{ newId: () => `event_batch_${nextFixture}_${++id}` },
			),
			close: () => transaction.close(),
		};
	}
	async function counters(conversationId: string, executionId: string) {
		const [state] = await client`
			select
				(select count(*)::int from platform.conversation_events
					where execution_id = ${executionId}) as events,
				(select last_conversation_cursor from platform.conversations
					where id = ${conversationId}) as conversation_cursor,
				(select last_event_sequence from platform.conversation_executions
					where execution_id = ${executionId}) as execution_sequence,
				(select last_runtime_cursor from platform.conversation_executions
					where execution_id = ${executionId}) as runtime_cursor
		`;
		return state;
	}

	it("commits consecutive deltas in order, replays them and continues with single events", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openBatchEvents();
		try {
			const batch = [1, 2, 3].map((index) =>
				eventInput(conversationId, executionId, `adapter_batch_${index}`),
			);
			const decisions = await events.persistBatch?.(batch);
			expect(
				decisions?.map((decision) =>
					decision.outcome === "stale"
						? [decision.outcome]
						: [
								decision.outcome,
								decision.event.sequence,
								decision.event.conversationCursor,
							],
				),
			).toEqual([
				["accepted", 1, 1],
				["accepted", 2, 2],
				["accepted", 3, 3],
			]);
			expect(await counters(conversationId, executionId)).toEqual({
				events: 3,
				conversation_cursor: "3",
				execution_sequence: "3",
				runtime_cursor: "runtime_cursor_adapter_batch_3",
			});

			// 重放已提交的前缀，只追加新事件。
			const resumed = await events.persistBatch?.([
				...batch.slice(1),
				eventInput(conversationId, executionId, "adapter_batch_4"),
			]);
			expect(resumed?.map((decision) => decision.outcome)).toEqual([
				"replayed",
				"replayed",
				"accepted",
			]);
			await expect(
				events.persist(
					eventInput(conversationId, executionId, "adapter_single_5"),
				),
			).resolves.toMatchObject({
				outcome: "accepted",
				event: { sequence: 5, conversationCursor: 5 },
			});
			expect(await counters(conversationId, executionId)).toEqual({
				events: 5,
				conversation_cursor: "5",
				execution_sequence: "5",
				runtime_cursor: "runtime_cursor_adapter_single_5",
			});
		} finally {
			await close();
		}
	});

	it("rejects a stale batch without advancing either cursor", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openBatchEvents();
		try {
			const decisions = await events.persistBatch?.(
				[1, 2].map((index) => ({
					...eventInput(conversationId, executionId, `adapter_stale_${index}`),
					deliveryFence: 4,
				})),
			);
			expect(decisions).toEqual([{ outcome: "stale" }, { outcome: "stale" }]);
			expect(await counters(conversationId, executionId)).toEqual({
				events: 0,
				conversation_cursor: "0",
				execution_sequence: "0",
				runtime_cursor: null,
			});
		} finally {
			await close();
		}
	});

	it("rolls back every event of a batch when the cursor update fails", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openBatchEvents();
		await armEventCommitFailure();
		try {
			await expect(
				events.persistBatch?.(
					[1, 2].map((index) =>
						eventInput(
							conversationId,
							executionId,
							`adapter_rollback_${index}`,
						),
					),
				),
			).rejects.toMatchObject({ code: "unavailable" });
		} finally {
			await disarmEventCommitFailure();
		}
		try {
			expect(await counters(conversationId, executionId)).toEqual({
				events: 0,
				conversation_cursor: "0",
				execution_sequence: "0",
				runtime_cursor: null,
			});
		} finally {
			await close();
		}
	});

	it("rejects a non-delta event in a batch at the adapter", async () => {
		const { conversationId, executionId } = await seedConversation();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		try {
			const command = {
				...eventInput(conversationId, executionId, "adapter_status"),
				event: {
					type: "execution.status" as const,
					status: "processing" as const,
				},
			};
			await expect(
				transaction.persistEvents(
					[{ command, eventDigest: "0".repeat(64) }],
					() => ({ outcome: "stale" }),
				),
			).rejects.toThrow();
			expect(await counters(conversationId, executionId)).toMatchObject({
				events: 0,
			});
		} finally {
			await transaction.close();
		}
	});
});

async function seedSkillExecution(
	agentId: string,
	actorId: string,
	binding: Omit<RuntimeSkillEvidenceEventV1["payload"], "fact">,
) {
	const { conversationId, executionId } = await seedConversation(
		agentId,
		actorId,
		"web",
	);
	const authorizationRevision = "authorization_event";
	const keyId = `synthetic-${executionId}`;
	const itemId = `conversation:native-capability:${executionId}`;
	await client`insert into platform.agents(id, authorization_revision) values (${agentId}, ${authorizationRevision})`;
	await client`insert into platform.relay_key_subjects(purpose, subject_id, last_version, current_version)
		values ('personal', ${actorId}, 1, 1)`;
	await client`insert into platform.relay_key_versions(purpose, subject_id, key_version, key_id, ciphertext)
		values ('personal', ${actorId}, 1, ${keyId}, ${client.json({
			purpose: "personal",
			subjectId: actorId,
			keyId,
			keyVersion: 1,
		})})`;
	await client`update platform.conversation_executions set runtime_submit_protocol='v4',
		original_operation_digest=${"e".repeat(43)}, execution_source='web',
		original_submit_host_session_ref='host-skill-fixture',
		relay_key_purpose='personal', relay_key_subject_id=${actorId},
		relay_key_id=${keyId}, relay_key_version=1 where execution_id=${executionId}`;
	await client`
		insert into platform.task_authorization_records(id, execution_id, boundary)
		values (${`grant:${executionId}`}, ${executionId}, ${client.json({
			schemaVersion: 1,
			principal: { kind: "user", id: actorId },
			agentId,
			channelId: "web",
			agentAuthorizationRevision: authorizationRevision,
			identityRevision: "identity-1",
			accessSources: [{ kind: "user", userId: actorId }],
		})})
	`;
	await client`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, status, attempt_count,
			 trace_id, request_id, available_at, lease_owner, lease_expires_at, delivery_fence, created_at, updated_at)
		values (${itemId}, 'conversation', ${conversationId}, 'conversation.native-capability.invoke.v1', ${client.json(
			{
				conversationId,
				executionId,
				agentId,
				actorId,
				channelId: "web",
				turnId: "turn_event",
				sessionGeneration: 3,
				capabilityKind: "skill",
				capabilityId: binding.capabilityId,
				capabilitySourceVersion: binding.version,
				directoryRevision: binding.directoryRevision,
				parametersDigest: binding.parametersDigest,
			},
		)}, 'processing', 1, 'trace-event', 'request-event', now(), 'worker-event',
			clock_timestamp() + interval '30 seconds', 5, now(), now())
	`;
	const write = {
		conversationId,
		hostSessionRef: "host-skill-fixture",
		agentId,
		actorId,
		authorizationRevision,
		sessionGeneration: 3,
		executionDeliveryFence: 5,
		dispatchLease: {
			schemaVersion: 1 as const,
			itemId,
			leaseOwner: "worker-event",
			deliveryFence: 5,
		},
		previousCursor: null,
		event: {
			schemaVersion: 3 as const,
			type: "skill.evidence" as const,
			executionId,
			adapterEventKey: "byte-event",
			cursor: "skill-cursor-bytes",
			occurredAt: "2026-01-01T00:00:00.000Z",
			payload: { ...binding, fact: "bytes_verified" as const },
		},
	};
	const accept = {
		...write,
		previousCursor: write.event.cursor,
		event: {
			...write.event,
			adapterEventKey: "native-event",
			cursor: "skill-cursor-native",
			payload: { ...binding, fact: "native_accepted" as const },
		},
	};
	return { write, accept };
}

const untrustedCodexSkill = {
	provider: "codex",
	sourceCommit: "a".repeat(40),
	version: "0.1.0-candidate.1",
	capabilityId: "1".repeat(64),
	directoryRevision: "2".repeat(64),
	parametersDigest: createHash("sha256").update("chosen.txt").digest("hex"),
	packageDigest:
		"1ab20d81137fec09e015d9eadf953b37f4514c3b2cc02ead0dd879e7c2a86889",
	manifestDigest:
		"9bbef33672b700f43a6e700263a51fef1a0d534d44bf9d4940af84006f37c2d0",
	operationRef: "operation",
	attemptRef: "original",
} as const;

it("keeps unanchored or historical facts out of an ordinary Codex Skill result", async () => {
	const { write, accept } = await seedSkillExecution(
		"codex-skill-agent",
		"codex-skill-actor",
		untrustedCodexSkill,
	);
	const { actorId, conversationId } = write;
	const { executionId } = write.event;
	const scope = { actorId, channelId: "web" };
	const adapter = new PostgresConversationEventTransactionV1({ databaseUrl });
	const reader = new PostgresConversationQueryV1({ databaseUrl });
	const detail = () => reader.getExecution(scope, conversationId, executionId);
	try {
		expect(await adapter.supportsSkillEvidence()).toBe(true);
		expect(await detail()).toMatchObject({
			execution: {
				executionId,
				status: "unknown",
				nativeInvocation: {
					kind: "skill",
					version: untrustedCodexSkill.version,
				},
			},
		});
		for (const changed of [
			{ actorId: "other-actor" },
			{ agentId: "other-agent" },
			{ sessionGeneration: 2 },
			{ executionDeliveryFence: 4 },
		])
			expect(await adapter.persistSkillEvidence({ ...write, ...changed })).toBe(
				"stale",
			);
		for (const input of [write, accept, write])
			await expect(adapter.persistSkillEvidence(input)).rejects.toMatchObject({
				code: "unavailable",
			});
		expect(await detail()).not.toHaveProperty("skillEvidence");
		expect(
			await client`select skill_evidence, last_runtime_cursor from platform.conversation_executions where execution_id=${executionId}`,
		).toEqual([{ skill_evidence: null, last_runtime_cursor: null }]);
		expect(
			await reader.getExecution(
				{ ...scope, actorId: "other-actor" },
				conversationId,
				executionId,
			),
		).toBeUndefined();

		// Restored rows are untrusted, even if all public selection fields happen to match.
		for (const bytes of [
			{ ...write.event, executionId: "previous-execution" },
			{ ...write.event, payload: { ...write.event.payload, version: "0.0.1" } },
			{
				...write.event,
				payload: { ...write.event.payload, parametersDigest: "5".repeat(64) },
			},
			write.event,
		]) {
			await client`update platform.conversation_executions set skill_evidence=${client.json({ bytes, native: accept.event })} where execution_id=${executionId}`;
			expect(await detail()).not.toHaveProperty("skillEvidence");
		}
	} finally {
		await Promise.all([adapter.close(), reader.close()]);
	}
});

it("refreshes the original ordinary Codex Skill reply and tool result without another delivery", async () => {
	const { write } = await seedSkillExecution(
		"codex-result-agent",
		"codex-result-actor",
		untrustedCodexSkill,
	);
	const { agentId, actorId, conversationId, dispatchLease } = write;
	const { executionId } = write.event;
	const { capabilityId, directoryRevision, version } = untrustedCodexSkill;
	await client`insert into platform.idempotency_records
		(id,scope_type,scope_id,actor_id,command_type,idempotency_key,request_digest,status,result)
		values (${`select-${executionId}`},'conversation',${conversationId},${actorId},'native-capability.invoke','selected',
			${"d".repeat(64)},'completed',${client.json({
				plan: {
					conversationId,
					executionId,
					actorId,
					agentId,
					channelId: "web",
					turnId: "turn_event",
					outbox: { id: dispatchLease.itemId },
					capability: {
						id: capabilityId,
						kind: "skill",
						name: "workspace-summary",
						directoryRevision,
						source: { name: "fixed-deployment", version },
					},
				},
			})})`;
	await client`update platform.conversation_executions set model_configuration_revision=1, model_option_id='option-1',
		reasoning_level='medium' where execution_id=${executionId}`;
	await client`insert into platform.audit_events
		(id,trace_id,actor_type,actor_id,action,target_type,target_id,outcome,request_id,agent_id,details)
		values (${`admit-${executionId}`},'original-trace','user',${actorId},'task.authorization.accepted','execution',
			${executionId},'succeeded','original-request',${agentId},${client.json({ authorizationRecordId: `grant:${executionId}` })})`;
	const adapter = new PostgresConversationEventTransactionV1({ databaseUrl });
	const reader = new PostgresConversationQueryV1({ databaseUrl });
	const events = createConversationEventUseCaseV1({ transaction: adapter });
	const input = (key: string) => ({
		...eventInput(conversationId, executionId, key),
		dispatchLease,
	});
	const model = {
		kind: "model",
		operationRef: "model",
		attemptRef: "model-attempt",
		model: {
			configVersion: "revision-1",
			modelOptionId: "option-1",
			modelId: "model-1",
			reasoningLevel: "medium",
		},
	} as const;
	const tool = {
		kind: "tool",
		toolId: "workspace.read_text_file",
		operationRef: "read",
		attemptRef: "read-attempt",
		parentOperationRef: model.operationRef,
	} as const;
	const operation = (fact: ConversationOperationFactV2) => ({
		...input(`${fact.operationRef}-${fact.phase}`),
		event: {
			type: "execution.operation" as const,
			schemaVersion: 2 as const,
			fact,
		},
	});
	const startedAt = "2026-09-04T00:00:00.000Z";
	const finishedAt = "2026-09-04T00:00:01.000Z";
	const result = operation({
		...tool,
		phase: "completed",
		startedAt,
		finishedAt,
	});
	try {
		for (const command of [
			operation({ ...model, phase: "intent" }),
			operation({ ...model, phase: "started", startedAt }),
			operation({ ...tool, phase: "intent" }),
			operation({ ...tool, phase: "started", startedAt }),
			result,
			operation({ ...model, phase: "completed", startedAt, finishedAt }),
			input("reply"),
			{
				...input("terminal"),
				event: { type: "execution.status", status: "completed" },
				transition: {
					executionStatus: "completed",
					conversationStatus: "ready",
				},
			} as const,
		])
			await expect(events.persist(command)).resolves.toMatchObject({
				outcome: "accepted",
			});
		const detail = () =>
			reader.getExecution(
				{ actorId, channelId: "web" },
				conversationId,
				executionId,
			);
		const original = await detail();
		expect(original?.execution).toMatchObject({
			executionId,
			status: "completed",
			nativeInvocation: { kind: "skill", name: "workspace-summary", version },
		});
		expect(original?.events).toHaveLength(8);
		expect(original?.events[4]).toMatchObject({
			eventType: "execution.operation",
			eventPayload: result.event.fact,
		});
		expect(original?.events[6]).toMatchObject({
			eventType: "text.delta",
			eventPayload: { text: "Hello" },
		});
		expect(original).not.toHaveProperty("skillEvidence");
		await expect(events.persist(result)).resolves.toMatchObject({
			outcome: "replayed",
		});
		await client`update platform.task_authorization_records set revoked_at=now() where execution_id=${executionId}`;
		expect(await detail()).toEqual(original);
		expect(
			await client`select attempt_count from platform.outbox_items where id=${dispatchLease.itemId}`,
		).toEqual([{ attempt_count: 1 }]);
	} finally {
		await Promise.all([adapter.close(), reader.close()]);
	}
});

it("commits private fixed Skill evidence with the original cursor, and refuses stale or conflicting writes", async () => {
	const agentId = "agent_skill_event";
	const actorId = "actor_skill_event";
	const sourceCommit = "a".repeat(40);
	const binding = {
		provider: "opencode" as const,
		sourceCommit,
		version: "1.0.0",
		capabilityId: "fixed-skill",
		directoryRevision: "fixed-directory",
		packageDigest: "b".repeat(64),
		manifestDigest: "c".repeat(64),
		parametersDigest: "d".repeat(64),
		operationRef: "skill-original",
		attemptRef: "skill-attempt-1",
	};
	const { write, accept } = await seedSkillExecution(agentId, actorId, binding);
	const { conversationId } = write;
	const { executionId } = write.event;
	await client`
		insert into platform.conversation_audit_events
			(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
		values (${`sandbox:${conversationId}`}, ${conversationId}, null, ${agentId}, ${actorId}, 'conversation.sandbox.allocated',
			'trace-event', 'request-event', now(), ${client.json({
				paseoStdioCandidate: {
					provider: binding.provider,
					sourceCommit,
					sha256: "f".repeat(64),
					validUntil: Date.now() + 60_000,
				},
			})})
	`;
	const scope = { actorId, channelId: "web" };
	const adapter = new PostgresConversationEventTransactionV1({ databaseUrl });
	const reader = new PostgresConversationQueryV1({ databaseUrl });
	try {
		expect(await adapter.supportsSkillEvidence()).toBe(true);
		await expect(adapter.persistSkillEvidence(accept)).rejects.toThrow();
		expect(await adapter.persistSkillEvidence(write)).toBe("persisted");
		const resumed = new PostgresConversationEventTransactionV1({ databaseUrl });
		try {
			expect(await resumed.persistSkillEvidence(write)).toBe("persisted");
			await expect(
				resumed.persistSkillEvidence({
					...accept,
					event: {
						...accept.event,
						payload: { ...accept.event.payload, packageDigest: "f".repeat(64) },
					},
				}),
			).rejects.toThrow();
			await expect(
				resumed.persistSkillEvidence({
					...accept,
					previousCursor: "not-committed",
				}),
			).rejects.toThrow();
			expect(
				await resumed.persistSkillEvidence({
					...accept,
					executionDeliveryFence: 4,
				}),
			).toBe("stale");
			expect(
				await resumed.persistSkillEvidence({
					...accept,
					hostSessionRef: "other-session",
				}),
			).toBe("stale");
			expect(
				await resumed.persistSkillEvidence({
					...accept,
					event: {
						...accept.event,
						payload: {
							...accept.event.payload,
							parametersDigest: "f".repeat(64),
						},
					},
				}),
			).toBe("stale");
			expect(await resumed.persistSkillEvidence(accept)).toBe("persisted");
		} finally {
			await resumed.close();
		}
		expect(
			await reader.getExecution(scope, conversationId, executionId),
		).toMatchObject({
			events: [],
			skillEvidence: {
				byteVerification: { status: "verified" },
				nativeAcceptance: { status: "verified" },
			},
		});
		expect(
			await reader.getExecution(
				{ ...scope, actorId: "other-user" },
				conversationId,
				executionId,
			),
		).toBeUndefined();
		// Restored evidence must still match the original execution and authorization.
		await client`update platform.conversation_executions
			set skill_evidence=jsonb_set(skill_evidence,'{native,payload,attemptRef}','"older-attempt"')
			where execution_id=${executionId}`;
		expect(
			await reader.getExecution(scope, conversationId, executionId),
		).toMatchObject({
			skillEvidence: {
				byteVerification: { status: "verified" },
				nativeAcceptance: {
					status: "unverified",
					reason: "NATIVE_ACCEPTANCE_UNCONFIRMED",
				},
			},
		});
		await client`update platform.task_authorization_records
			set boundary=jsonb_set(boundary,'{principal,id}','"other-actor"') where execution_id=${executionId}`;
		expect(
			await reader.getExecution(scope, conversationId, executionId),
		).not.toHaveProperty("skillEvidence");
		await client`update platform.task_authorization_records
			set boundary=jsonb_set(boundary,'{principal,id}',to_jsonb(${actorId}::text)) where execution_id=${executionId}`;
		// An incomplete allocation cannot substantiate a receipt or hide the original business result.
		const [audit] =
			await client`select details from platform.conversation_audit_events where id=${`sandbox:${conversationId}`}`;
		await client`update platform.conversation_audit_events set details=details #- '{paseoStdioCandidate,provider}'
			where id=${`sandbox:${conversationId}`}`;
		const incomplete = await reader.getExecution(
			scope,
			conversationId,
			executionId,
		);
		expect(incomplete?.execution.executionId).toBe(executionId);
		expect(incomplete).not.toHaveProperty("skillEvidence");
		await client`update platform.conversation_audit_events set details=${client.json(audit?.details)}
			where id=${`sandbox:${conversationId}`}`;
		await client`update platform.task_authorization_records set revoked_at=now() where execution_id=${executionId}`;
		expect(await adapter.persistSkillEvidence(accept)).toBe("stale");
		expect(
			await reader.getExecution(scope, conversationId, executionId),
		).not.toHaveProperty("skillEvidence");
		expect(
			await client`select last_runtime_cursor from platform.conversation_executions where execution_id=${executionId}`,
		).toEqual([{ last_runtime_cursor: accept.event.cursor }]);
	} finally {
		await Promise.all([adapter.close(), reader.close()]);
	}
});

describe("PostgreSQL Conversation event transaction", () => {
	it("rejects new and replayed events after the Execution loses its Sandbox binding", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_sandbox_binding");
		try {
			const input = eventInput(conversationId, executionId);
			await expect(events.persist(input)).resolves.toMatchObject({
				outcome: "accepted",
			});
			await client`update platform.conversation_executions set sandbox_id = null
				where execution_id = ${executionId}`;
			await expect(events.persist(input)).rejects.toMatchObject({
				code: "unavailable",
			});
			await expect(
				events.persist(
					eventInput(conversationId, executionId, "new_after_binding_loss"),
				),
			).rejects.toMatchObject({ code: "unavailable" });
			expect(
				await client`select count(*)::int as count from platform.conversation_events
				where execution_id = ${executionId}`,
			).toEqual([{ count: 1 }]);
		} finally {
			await close();
		}
	});

	it("atomically persists once, records the private runtime cursor, and replays before stale fencing", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_postgres_1");
		try {
			const input = eventInput(conversationId, executionId);
			const accepted = await events.persist(input);
			if (accepted.outcome !== "accepted") {
				throw new Error("Expected the new event to be accepted");
			}
			expect(accepted.event).toMatchObject({
				eventId: "event_postgres_1",
				sequence: 1,
				conversationCursor: 1,
				event: input.event,
			});
			expect(accepted.event).not.toHaveProperty("runtimeCursor");

			expect(
				await events.persist({
					...input,
					deliveryFence: input.deliveryFence - 1,
				}),
			).toEqual({ outcome: "replayed", event: accepted.event });

			const [state] = await client`
				select
					(select count(*)::int from platform.conversation_events
						where execution_id = ${executionId}) as events,
					(select last_conversation_cursor from platform.conversations
						where id = ${conversationId}) as conversation_cursor,
					(select last_event_sequence from platform.conversation_executions
						where execution_id = ${executionId}) as execution_sequence,
					(select last_runtime_cursor from platform.conversation_executions
						where execution_id = ${executionId}) as runtime_cursor
			`;
			expect(state).toEqual({
				events: 1,
				conversation_cursor: "1",
				execution_sequence: "1",
				runtime_cursor: input.runtimeCursor,
			});
			const [stored] = await client`
				select event_payload, runtime_cursor, source
				from platform.conversation_events
				where execution_id = ${executionId}
			`;
			expect(stored).toEqual({
				event_payload: input.event,
				runtime_cursor: input.runtimeCursor,
				source: "runtime",
			});
		} finally {
			await close();
		}
	});

	it("rejects a first stale event without advancing either cursor", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_postgres_stale");
		try {
			const input = eventInput(conversationId, executionId);
			await expect(
				events.persist({
					...input,
					sessionGeneration: input.sessionGeneration - 1,
				}),
			).resolves.toEqual({ outcome: "stale" });
			await expect(
				events.persist({ ...input, deliveryFence: input.deliveryFence - 1 }),
			).resolves.toEqual({ outcome: "stale" });

			const [state] = await client`
				select
					(select count(*)::int from platform.conversation_events
						where execution_id = ${executionId}) as events,
					(select last_conversation_cursor from platform.conversations
						where id = ${conversationId}) as conversation_cursor,
					(select last_event_sequence from platform.conversation_executions
						where execution_id = ${executionId}) as execution_sequence,
					(select last_runtime_cursor from platform.conversation_executions
						where execution_id = ${executionId}) as runtime_cursor
			`;
			expect(state).toEqual({
				events: 0,
				conversation_cursor: "0",
				execution_sequence: "0",
				runtime_cursor: null,
			});
		} finally {
			await close();
		}
	});

	it("commits an event and its status transition atomically", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_postgres_terminal");
		try {
			await expect(
				events.persist({
					...eventInput(conversationId, executionId),
					event: { type: "execution.status", status: "completed" },
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
				}),
			).resolves.toMatchObject({ outcome: "accepted" });
			const [state] = await client`
				select c.status as conversation_status,
					c.last_conversation_cursor::int as conversation_cursor,
					e.status as execution_status,
					e.last_event_sequence::int as execution_sequence,
					e.last_runtime_cursor as runtime_cursor
				from platform.conversations c
				join platform.conversation_executions e
					on e.conversation_id = c.id
				where c.id = ${conversationId} and e.execution_id = ${executionId}
			`;
			expect(state).toEqual({
				conversation_status: "ready",
				conversation_cursor: 1,
				execution_status: "completed",
				execution_sequence: 1,
				runtime_cursor: "runtime_cursor_adapter_event_1",
			});
		} finally {
			await close();
		}
	});

	it.each(["unknown", "processing"] as const)(
		"never releases %s capacity through a submitted status event",
		async (status) => {
			const { conversationId, executionId } = await seedConversation();
			await client`update platform.conversation_executions set status = ${status} where execution_id = ${executionId}`;
			const { events, close } = openEvents(`event_no_demotion_${status}`);
			try {
				await expect(
					events.persist({
						...eventInput(conversationId, executionId),
						event: { type: "execution.status", status: "submitted" },
						transition: {
							executionStatus: "submitted",
							conversationStatus: "active",
						},
					}),
				).rejects.toMatchObject({ code: "unavailable" });
				const [state] =
					await client`select status, last_event_sequence::int as sequence from platform.conversation_executions where execution_id = ${executionId}`;
				expect(state).toEqual({ status, sequence: 0 });
				const [count] =
					await client`select count(*)::int as count from platform.conversation_events where execution_id = ${executionId}`;
				expect(count?.count).toBe(0);
			} finally {
				await close();
			}
		},
	);

	it("allows the normal submitted to processing transition", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_submitted_processing");
		try {
			await expect(
				events.persist({
					...eventInput(conversationId, executionId),
					event: { type: "execution.status", status: "processing" },
					transition: {
						executionStatus: "processing",
						conversationStatus: "active",
					},
				}),
			).resolves.toMatchObject({ outcome: "accepted" });
			const [state] = await client`
				select status, last_event_sequence::int as sequence
				from platform.conversation_executions
				where execution_id = ${executionId}`;
			expect(state).toEqual({ status: "processing", sequence: 1 });
		} finally {
			await close();
		}
	});

	it("rolls back an event that would rewrite a terminal Execution", async () => {
		const { conversationId, executionId } = await seedConversation();
		await client`
			update platform.conversation_executions set status = 'completed'
			where execution_id = ${executionId}
		`;
		const { events, close } = openEvents("event_postgres_late_running");
		try {
			await expect(
				events.persist({
					...eventInput(conversationId, executionId),
					event: { type: "execution.status", status: "processing" },
					transition: {
						executionStatus: "processing",
						conversationStatus: "active",
					},
				}),
			).rejects.toMatchObject({ code: "unavailable" });
			const [state] = await client`
				select e.status as execution_status,
					e.last_event_sequence::int as execution_sequence,
					e.last_runtime_cursor as runtime_cursor,
					(select count(*)::int from platform.conversation_events
						where execution_id = ${executionId}) as events
				from platform.conversation_executions e
				where e.execution_id = ${executionId}
			`;
			expect(state).toEqual({
				execution_status: "completed",
				execution_sequence: 0,
				runtime_cursor: null,
				events: 0,
			});
		} finally {
			await close();
		}
	});

	it("rejects a new Runtime event after its dispatch lease expires", async () => {
		const { conversationId, executionId } = await seedConversation();
		const itemId = `conversation:turn:${executionId}`;
		await client`
			insert into platform.outbox_items
				(id, scope_type, scope_id, operation, payload, status, attempt_count,
				 trace_id, request_id, available_at, lease_owner, lease_expires_at,
				 delivery_fence, created_at, updated_at)
			values
				(${itemId}, 'conversation', ${conversationId},
				 'conversation.turn.submit.v1', ${client.json({})}, 'processing', 1,
				 'trace-event-lease', 'request-event-lease', now(), 'worker-event',
				 clock_timestamp() - interval '1 second', 7, now(), now())
		`;
		const { events, close } = openEvents("event_postgres_expired_lease");
		const input = {
			...eventInput(conversationId, executionId),
			dispatchLease: {
				schemaVersion: 1 as const,
				itemId,
				leaseOwner: "worker-event",
				deliveryFence: 7,
			},
		};
		try {
			await expect(events.persist(input)).resolves.toEqual({
				outcome: "stale",
			});
			await client`
				update platform.outbox_items
				set lease_expires_at = clock_timestamp() + interval '30 seconds'
				where id = ${itemId}
			`;
			await expect(events.persist(input)).resolves.toMatchObject({
				outcome: "accepted",
			});
		} finally {
			await close();
		}
	});

	it("uses database time for operational event updates", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_postgres_database_time");
		const input = {
			...eventInput(conversationId, executionId),
			occurredAt: "2099-01-01T00:00:00.000Z",
		};
		try {
			await expect(events.persist(input)).resolves.toMatchObject({
				outcome: "accepted",
			});
			const [timestamps] = await client<
				{
					conversation_updated_at: Date;
					execution_updated_at: Date;
				}[]
			>`
				select c.updated_at as conversation_updated_at,
					e.updated_at as execution_updated_at
				from platform.conversations c
				join platform.conversation_executions e on e.execution_id = ${executionId}
				where c.id = ${conversationId}
			`;
			if (!timestamps) throw new Error("Expected persisted timestamps");
			const future = new Date(input.occurredAt).getTime();
			expect(timestamps.conversation_updated_at.getTime()).toBeLessThan(future);
			expect(timestamps.execution_updated_at.getTime()).toBeLessThan(future);
		} finally {
			await close();
		}
	});

	it("rejects an event that pairs an Execution with another Conversation", async () => {
		const execution = await seedConversation();
		const conversation = await seedConversation();
		await expect(
			client`
				insert into platform.conversation_events
					(event_id, conversation_id, execution_id, adapter_event_key, sequence,
						 conversation_cursor, event_type, event_payload, event_digest,
						 runtime_cursor, occurred_at, source)
				values
					(${`event_cross_conversation_${nextFixture++}`},
					 ${conversation.conversationId}, ${execution.executionId}, 'adapter_cross', 1,
					 1, 'text.delta', ${client.json({ type: "text.delta", text: "Hello" })},
						 ${"0".repeat(64)}, 'runtime_cross', now(), 'runtime')
			`,
		).rejects.toMatchObject({
			constraint_name: "conversation_event_execution_conversation_fk",
		});
	});

	it("wakes listeners with only the Conversation id after an event commits (#1561)", async () => {
		const { conversationId, executionId } = await seedConversation();
		const woken: string[] = [];
		const listener = new PostgresCommitWakeupListenerV1({
			databaseUrl,
			channel: conversationEventWakeChannelV1,
			onWake: (payload) => woken.push(payload),
		});
		await listener.start();
		try {
			const insert = (eventId: string, sequence: number) => client`
				insert into platform.conversation_events
					(event_id, conversation_id, execution_id, adapter_event_key, sequence,
					 conversation_cursor, event_type, event_payload, event_digest,
					 runtime_cursor, occurred_at, source)
				values
					(${eventId}, ${conversationId}, ${executionId}, ${`adapter_${eventId}`},
					 ${sequence}, ${sequence}, 'text.delta',
					 ${client.json({ type: "text.delta", text: "private text" })},
					 ${"0".repeat(64)}, ${`cursor_${eventId}`}, now(), 'runtime')
			`;
			// A rolled back event never wakes anyone.
			await expect(
				client.begin(async (transaction) => {
					await transaction`
						insert into platform.conversation_events
							(event_id, conversation_id, execution_id, adapter_event_key, sequence,
							 conversation_cursor, event_type, event_payload, event_digest,
							 runtime_cursor, occurred_at, source)
						values
							('event_wake_rollback', ${conversationId}, ${executionId},
							 'adapter_event_wake_rollback', 1, 1, 'text.delta',
							 ${transaction.json({ type: "text.delta", text: "x" })},
							 ${"0".repeat(64)}, 'cursor_rollback', now(), 'runtime')`;
					throw new Error("rollback");
				}),
			).rejects.toThrow("rollback");
			await client`select pg_sleep(0.3)`;
			expect(woken).toEqual([]);
			await insert("event_wake_committed", 1);
			await expect
				.poll(() => woken, { timeout: 5_000 })
				.toEqual([conversationId]);
		} finally {
			await listener.close();
		}
	});

	it("enforces the persisted source, event type, and Runtime cursor binding", async () => {
		const { conversationId, executionId } = await seedConversation();
		const insert = (
			eventId: string,
			source: string,
			eventType: string,
			runtimeCursor: string | null,
			payload: Record<string, string | null> = { type: eventType },
			sequence = 1,
		) => client`
			insert into platform.conversation_events
				(event_id, conversation_id, execution_id, adapter_event_key, sequence,
				 conversation_cursor, event_type, event_payload, event_digest,
				 runtime_cursor, occurred_at, source)
			values
				(${eventId}, ${conversationId}, ${executionId}, ${`adapter_${eventId}`}, ${sequence},
				 ${sequence}, ${eventType}, ${client.json(payload)}, ${"0".repeat(64)},
				 ${runtimeCursor}, now(), ${source})
		`;
		await expect(
			insert(
				"event_runtime_fallback_forgery",
				"runtime",
				"model.selection.fell_back",
				"runtime_cursor_forged",
			),
		).rejects.toMatchObject({
			constraint_name: "conversation_event_source_binding",
		});
		await expect(
			insert("event_platform_runtime_cursor", "platform", "text.delta", null),
		).rejects.toMatchObject({
			constraint_name: "conversation_event_source_binding",
		});
		await expect(
			insert(
				"event_platform_invented_cursor",
				"platform",
				"model.selection.fell_back",
				"invented_runtime_cursor",
			),
		).rejects.toMatchObject({
			constraint_name: "conversation_event_source_binding",
		});
		// The Platform may record its own cancellation or a failure/unknown
		// transition observed before a Runtime terminal event arrives.
		for (const status of ["completed", "processing"]) {
			await expect(
				insert(
					`event_platform_status_${status}`,
					"platform",
					"execution.status",
					null,
					{ type: "execution.status", status },
				),
			).rejects.toMatchObject({
				constraint_name: "conversation_event_source_binding",
			});
		}
		for (const [index, status] of ["failed", "unknown"].entries()) {
			await expect(
				insert(
					`event_platform_status_${status}`,
					"platform",
					"execution.status",
					null,
					{ type: "execution.status", status },
					index + 2,
				),
			).resolves.toEqual([]);
		}
		// A missing or JSON-null status must not slip through as SQL NULL.
		for (const [eventId, payload] of [
			["event_platform_status_missing", { type: "execution.status" }],
			[
				"event_platform_status_null",
				{ type: "execution.status", status: null },
			],
		] as const) {
			await expect(
				insert(eventId, "platform", "execution.status", null, payload),
			).rejects.toMatchObject({
				constraint_name: "conversation_event_source_binding",
			});
		}
		await expect(
			insert(
				"event_platform_cancelled_cursor",
				"platform",
				"execution.status",
				"invented_runtime_cursor",
				{ type: "execution.status", status: "cancelled" },
			),
		).rejects.toMatchObject({
			constraint_name: "conversation_event_source_binding",
		});
		await expect(
			insert("event_platform_cancelled", "platform", "execution.status", null, {
				type: "execution.status",
				status: "cancelled",
			}),
		).resolves.toBeDefined();
	});

	it("rolls back a failed new-event write without advancing either cursor", async () => {
		const { conversationId, executionId } = await seedConversation();
		const { events, close } = openEvents("event_postgres_rollback");
		const functionName = "platform.conversation_event_insert_failure";
		const triggerName = "conversation_event_insert_failure";
		await client.unsafe(`
			create function ${functionName}() returns trigger language plpgsql as $$
			begin
				raise exception 'injected conversation event insert failure';
			end
			$$
		`);
		await client.unsafe(
			`create trigger ${triggerName} before insert on platform.conversation_events
				for each row execute function ${functionName}()`,
		);
		try {
			await expect(
				events.persist(eventInput(conversationId, executionId)),
			).rejects.toMatchObject({ code: "unavailable" });
		} finally {
			await client.unsafe(
				`drop trigger if exists ${triggerName} on platform.conversation_events`,
			);
			await client.unsafe(`drop function if exists ${functionName}()`);
			await close();
		}

		const [state] = await client`
			select
				(select count(*)::int from platform.conversation_events
					where execution_id = ${executionId}) as events,
				(select last_conversation_cursor from platform.conversations
					where id = ${conversationId}) as conversation_cursor,
				(select last_event_sequence from platform.conversation_executions
					where execution_id = ${executionId}) as execution_sequence,
				(select last_runtime_cursor from platform.conversation_executions
					where execution_id = ${executionId}) as runtime_cursor
		`;
		expect(state).toEqual({
			events: 0,
			conversation_cursor: "0",
			execution_sequence: "0",
			runtime_cursor: null,
		});
	});

	it("serializes distinct adapter events and preserves their durable allocation after restart", async () => {
		const { conversationId, executionId } = await seedConversation();
		const first = openEvents("event_postgres_concurrent_1");
		const second = openEvents("event_postgres_concurrent_2");
		let firstClosed = false;
		try {
			const results = await Promise.all([
				first.events.persist(
					eventInput(conversationId, executionId, "adapter_event_1"),
				),
				second.events.persist(
					eventInput(conversationId, executionId, "adapter_event_2"),
				),
			]);
			const allocated = results.map((result) => {
				if (result.outcome !== "accepted") {
					throw new Error("Expected concurrent event acceptance");
				}
				return result.event;
			});
			expect(allocated.map((event) => event.sequence).toSorted()).toEqual([
				1, 2,
			]);
			expect(
				allocated.map((event) => event.conversationCursor).toSorted(),
			).toEqual([1, 2]);

			await first.close();
			firstClosed = true;
			const restarted = openEvents("event_postgres_unused_after_restart");
			try {
				const replayed = await restarted.events.persist(
					eventInput(conversationId, executionId, "adapter_event_1"),
				);
				expect(replayed).toMatchObject({ outcome: "replayed" });
				if (replayed.outcome !== "replayed") {
					throw new Error("Expected persisted event replay after restart");
				}
				if (results[0]?.outcome !== "accepted") {
					throw new Error("Expected the first adapter event to be accepted");
				}
				expect(replayed.event).toEqual(results[0].event);
			} finally {
				await restarted.close();
			}
		} finally {
			if (!firstClosed) await first.close();
			await second.close();
		}
	});
});

it("rejects unconfirmed, forged metadata and cross-scope result files before advancing history", async () => {
	await seedConformanceConversation();
	const [fileRow] = await client<
		{ record: FileRecordV1 }[]
	>`select record from platform.files where file_id = 'file_fixture'`;
	if (!fileRow) throw new Error("Missing result fixture");
	const original = fileRow.record;
	const runtime = openEvents("file_event_authority");
	const command = {
		...eventInput(conformanceConversationId, conformanceExecutionId),
		event: {
			type: "result.file" as const,
			fileId: "file_fixture",
			name: "fixture.txt",
			mediaType: "text/plain",
			sizeBytes: 16,
		},
	};
	try {
		for (const change of [
			{ status: "pending" },
			{ status: "deleted" },
			{ kind: "attachment" },
			{ actorId: "other" },
			{ agentId: "other" },
			{ channelId: "other" },
			{ executionId: "other" },
			{ sessionGeneration: 4 },
			{ descriptor: { ...original.descriptor, name: "forged.txt" } },
			{ descriptor: { ...original.descriptor, mediaType: "image/png" } },
			{ descriptor: { ...original.descriptor, sizeBytes: 17 } },
		]) {
			await client`update platform.files set actor_id = ${change.actorId ?? original.actorId}, record = ${client.json({ ...original, ...change } as unknown as Parameters<typeof client.json>[0])} where file_id = 'file_fixture'`;
			await expect(runtime.events.persist(command)).rejects.toMatchObject({
				code: "unavailable",
			});
		}
		const [state] =
			await client`select last_conversation_cursor from platform.conversations where id = ${conformanceConversationId}`;
		expect(Number(state?.last_conversation_cursor)).toBe(0);
		await client`update platform.files set actor_id = ${original.actorId}, record = ${client.json(original as unknown as Parameters<typeof client.json>[0])} where file_id = 'file_fixture'`;
		expect((await runtime.events.persist(command)).outcome).toBe("accepted");
		expect((await runtime.events.persist(command)).outcome).toBe("replayed");
	} finally {
		await runtime.close();
	}
});

it("persists result.file V2 only when its workspace reference matches the file record (#3226)", async () => {
	await seedConformanceConversation();
	const [fileRow] = await client<
		{ record: FileRecordV1 }[]
	>`select record from platform.files where file_id = 'file_fixture'`;
	if (!fileRow) throw new Error("Missing result fixture");
	const original = fileRow.record;
	const runtime = openEvents("file_event_workspace_reference");
	const base = eventInput(conformanceConversationId, conformanceExecutionId);
	const event = {
		type: "result.file" as const,
		fileId: "file_fixture",
		name: "fixture.txt",
		mediaType: "text/plain",
		sizeBytes: 16,
	};
	try {
		// 记录在分配结果意图时写入了工作区引用：V1 事件、null 与其他路径都与记录不一致。
		await client`update platform.files set record = ${client.json({ ...original, workspaceReference: "out/fixture.txt" } as unknown as Parameters<typeof client.json>[0])} where file_id = 'file_fixture'`;
		for (const change of [
			{},
			{ workspaceReference: null },
			{ workspaceReference: "out/other.txt" },
		]) {
			await expect(
				runtime.events.persist({ ...base, event: { ...event, ...change } }),
			).rejects.toMatchObject({ code: "unavailable" });
		}
		const [state] =
			await client`select last_conversation_cursor from platform.conversations where id = ${conformanceConversationId}`;
		expect(Number(state?.last_conversation_cursor)).toBe(0);
		const command = {
			...base,
			event: { ...event, workspaceReference: "out/fixture.txt" },
		};
		expect((await runtime.events.persist(command)).outcome).toBe("accepted");
		expect((await runtime.events.persist(command)).outcome).toBe("replayed");
		const [stored] = await client`
			select event_payload from platform.conversation_events
			where execution_id = ${conformanceExecutionId} and event_type = 'result.file'
		`;
		expect(stored?.event_payload).toMatchObject({
			fileId: "file_fixture",
			workspaceReference: "out/fixture.txt",
		});
	} finally {
		await client`update platform.files set record = ${client.json(original as unknown as Parameters<typeof client.json>[0])} where file_id = 'file_fixture'`;
		await runtime.close();
	}
});

it.each([
	["23514", "EVENT_DATABASE_CONSTRAINT"],
	["22001", "EVENT_DATABASE_DATA_INVALID"],
	["40001", "EVENT_DATABASE_TRANSACTION"],
	["08006", "EVENT_DATABASE_UNAVAILABLE"],
	["P0001", undefined],
])(
	"classifies PostgreSQL %s without retaining a constraint, query or message (#4377)",
	async (sqlState, reason) => {
		const ids = await seedConversation();
		const adapter = openEvents(`${ids.executionId}-failure`);
		try {
			await client.unsafe(
				`create function platform.event_diagnostic_failure() returns trigger language plpgsql as $$ begin raise exception using errcode = '${sqlState}', constraint = 'PRIVATE_CONSTRAINT_SENTINEL', message = 'PRIVATE_MESSAGE_SENTINEL', detail = 'PRIVATE_PARAMETER_SENTINEL'; end $$`,
			);
			await client.unsafe(
				"create trigger event_diagnostic_failure before update on platform.conversation_executions for each row execute function platform.event_diagnostic_failure()",
			);
			const error = await adapter.events
				.persist(eventInput(ids.conversationId, ids.executionId))
				.catch((error: unknown) => error);
			expect(error).toMatchObject({
				code: "unavailable",
				persistenceReason: reason,
			});
			expectFixedPersistenceFailure(error);
			const [row] =
				await client`select last_event_sequence::int as sequence, last_runtime_cursor from platform.conversation_executions where execution_id = ${ids.executionId}`;
			expect(row).toMatchObject({ sequence: 0, last_runtime_cursor: null });
		} finally {
			await client.unsafe(
				"drop trigger if exists event_diagnostic_failure on platform.conversation_executions",
			);
			await client.unsafe(
				"drop function if exists platform.event_diagnostic_failure()",
			);
			await adapter.close();
		}
	},
);

it.each(["refused", "timeout"] as const)(
	"classifies a real postgres.js client connection %s as unavailable (S1 #4377)",
	async (mode) => {
		const sockets = new Set<Socket>();
		const server = createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		let port = 1;
		if (mode !== "refused") {
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Missing local socket");
			port = address.port;
		}
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl: `postgres://synthetic:synthetic@127.0.0.1:${port}/synthetic?connect_timeout=1`,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		try {
			const error = await events
				.persist(eventInput("conversation_connection", "execution_connection"))
				.catch((error: unknown) => error);
			expect(error).toMatchObject({
				code: "unavailable",
				persistenceReason: "EVENT_DATABASE_UNAVAILABLE",
			});
			expectFixedPersistenceFailure(error);
		} finally {
			for (const socket of sockets) socket.destroy();
			await transaction.close();
			if (server.listening)
				await new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				);
		}
	},
);

it.each([
	["ECONNREFUSED", "EVENT_DATABASE_UNAVAILABLE"],
	["ECONNRESET", "EVENT_DATABASE_UNAVAILABLE"],
	["ETIMEDOUT", "EVENT_DATABASE_UNAVAILABLE"],
	["EPIPE", "EVENT_DATABASE_UNAVAILABLE"],
	["CONNECT_TIMEOUT", "EVENT_DATABASE_UNAVAILABLE"],
	["CONNECTION_CLOSED", "EVENT_DATABASE_UNAVAILABLE"],
	["CONNECTION_ENDED", "EVENT_DATABASE_UNAVAILABLE"],
	["CONNECTION_DESTROYED", "EVENT_DATABASE_UNAVAILABLE"],
	["CONNECTION_CLOSED_PRIVATE", undefined],
	["PRIVATE_UNKNOWN", undefined],
] as const)(
	"only classifies the exact client code %s (S1 #4377)",
	async (code, reason) => {
		const ids = await seedConversation();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({
			transaction: {
				persistEvent(request, _decide) {
					return transaction.persistEvent(request, () => {
						throw Object.assign(new Error("PRIVATE_MESSAGE_SENTINEL"), {
							code,
							cause: "PRIVATE_CAUSE_SENTINEL",
							query: "PRIVATE_QUERY_SENTINEL",
						});
					});
				},
			},
		});
		try {
			const error = await events
				.persist(eventInput(ids.conversationId, ids.executionId))
				.catch((error: unknown) => error);
			expect(error).toMatchObject({
				code: "unavailable",
				persistenceReason: reason,
			});
			expectFixedPersistenceFailure(error);
		} finally {
			await transaction.close();
		}
	},
);

function expectFixedPersistenceFailure(error: unknown) {
	expect(error).toBeInstanceOf(ConversationEventError);
	const failure = error as ConversationEventError;
	expect(failure.message).toBe("Conversation event persistence is unavailable");
	expect(failure).not.toHaveProperty("cause");
	expect(Object.getPrototypeOf(failure)).toBe(ConversationEventError.prototype);
	expect(Object.getOwnPropertyNames(failure).sort()).toEqual(
		["code", "message", "name", "persistenceReason", "stack"].sort(),
	);
	expect(Object.getOwnPropertySymbols(failure)).toEqual([]);
	expect(failure.stack).not.toContain("PRIVATE_");
}

it("persists and replays only the leased personal Runtime receipt in its original conversation", async () => {
	const agent = "personal-events-agent";
	const owner = "personal-events-owner";
	const service = "personal-events-service";
	await client`insert into platform.agents (id) values (${agent})`;
	await client`insert into platform.agent_owners (agent_id,owner_id,created_at) values (${agent},${owner},now())`;
	await client`insert into platform.external_services(id,revision,active) values(${service},1,1)`;
	await client`insert into platform.external_service_versions(id,revision,url,credential,runtime_discovery)
		values(${service},1,'https://provider.example.invalid','{}',true)`;
	await client`insert into platform.agent_personal_runtime_bindings(agent_id,revision,owner_id,service_id,target)
		values(${agent},1,${owner},${service},'{"deviceRef":"test-device","runtimeRef":"test-runtime"}')`;
	const { conversationId, executionId } = await seedConversation(
		agent,
		owner,
		"web",
		true,
	);
	const itemId = `conversation:turn:${executionId}`;
	const sessionRef = "original-provider-session";
	const cwd = "/fixture/workspace";
	await client`update platform.conversation_executions set personal_session_ref=${sessionRef}, personal_workspace_ref=${cwd}, personal_submit_fence=5 where execution_id=${executionId}`;
	await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,status,lease_owner,
		lease_expires_at,delivery_fence,trace_id,request_id)
		values(${itemId},'conversation',${conversationId},'conversation.turn.submit.v1',${client.json({ executionId })},'processing','event-worker',
		clock_timestamp()+interval '1 minute',5,'event-trace','event-request')`;
	const hash = createHash("sha256").update(sessionRef).digest("hex");
	function command(key: string) {
		const adapterEventKey = `${key}:${hash}`;
		return {
			...eventInput(conversationId, executionId, adapterEventKey),
			runtimeCursor: adapterEventKey,
			dispatchLease: {
				schemaVersion: 1 as const,
				itemId,
				leaseOwner: "event-worker",
				deliveryFence: 5,
			},
		};
	}
	const workspace = {
		...command("external-workspace-verified"),
		event: {
			type: "execution.detail" as const,
			category: "status" as const,
			summary: `实际工作区 ${cwd}`,
		},
	};
	const answer = command("external-answer");
	const terminal = {
		...command("external-terminal"),
		event: { type: "execution.status" as const, status: "completed" as const },
		transition: {
			executionStatus: "completed" as const,
			conversationStatus: "ready" as const,
		},
	};
	const transaction = new PostgresConversationEventTransactionV1({
		databaseUrl,
	});
	const events = createConversationEventUseCaseV1({ transaction });
	const query = new PostgresConversationQueryV1({ databaseUrl });
	try {
		for (const forged of [
			{ ...answer, dispatchLease: undefined },
			{
				...answer,
				dispatchLease: {
					...answer.dispatchLease,
					leaseOwner: "another-worker",
				},
			},
			{
				...answer,
				adapterEventKey: "external-answer:wrong-session",
				runtimeCursor: "external-answer:wrong-session",
			},
			{
				...workspace,
				event: { ...workspace.event, summary: "unverified path" },
			},
			{
				...answer,
				event: {
					type: "reasoning.delta" as const,
					kind: "raw" as const,
					text: "wrong event type",
				},
			},
		])
			expect(await events.persist(forged)).toEqual({ outcome: "stale" });
		for (const entry of [workspace, answer, terminal]) {
			expect((await events.persist(entry)).outcome).toBe("accepted");
			expect((await events.persist(entry)).outcome).toBe("replayed");
		}
		const result = await query.replay(
			{ actorId: owner, channelId: "web" },
			conversationId,
			undefined,
		);
		expect(result).toMatchObject({
			outcome: "events",
			events: [workspace, answer, terminal].map(({ event }) => ({
				eventPayload: event,
			})),
		});
		expect(
			await client`select e.status,c.status as conversation_status from platform.conversation_executions e join platform.conversations c on c.id=e.conversation_id where e.execution_id=${executionId}`,
		).toMatchObject([{ status: "completed", conversation_status: "ready" }]);
		expect(
			await query.get(
				{ actorId: "another-owner", channelId: "web" },
				conversationId,
			),
		).toBeUndefined();
	} finally {
		await Promise.all([transaction.close(), query.close()]);
	}
});
