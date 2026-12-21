import {
	createHash,
	createPrivateKey,
	generateKeyPairSync,
	randomUUID,
	sign,
} from "node:crypto";
import type { SessionRecoveryInstallationV1 } from "@agent-infra/contracts/pilot";
import {
	type ExecutorInstanceMutationV2,
	executorInstanceAdoptionBytesV2,
	executorInstanceFactBytesV2,
	executorInstanceStartV2,
} from "@agent-infra/contracts/runtime";
import {
	type ConversationExecutionAuthorityV1,
	createAgentManagementV1,
	createNativeCapabilityAdmissionUseCaseV1,
	createTaskRuntimeAuthorizationUseCaseV1,
	emptyOperationsResourcesV2,
	projectConversationExecutionV1,
	type SessionSandboxReconciliationClaimV1,
	sessionRecoveryClaimSha256V1,
	type WorkloadExecutionCapacityV1,
} from "@agent-infra/platform-core";
import { FakeNativeCapabilityMetadataRevalidationV1 } from "@agent-infra/platform-core/testing";
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	workloadDesiredFixture,
	workloadTestPolicy,
} from "../../../apps/platform-worker/src/kubernetes.fixture.ts";
import { createPersonalRuntimeDispatch } from "../../../apps/platform-worker/src/personal-runtime-dispatch.ts";
import { sessionSandboxModelProjectionFixture } from "../../../apps/platform-worker/src/test-support/session-sandbox-v4.ts";
import {
	createSessionSandboxWorkerPolicyV1,
	sessionRecoveryConversationAdmissionsV1,
	workloadResourceConfigurationHashV1,
} from "../../../apps/platform-worker/src/workload-runtime.ts";
import { workloadSkillFixtureV1 } from "../../../tests/fixtures/workload-skill.js";
import { browserConformanceCapability } from "../../agent-runtime/src/browser-conformance.test-support.js";
import { issueExecutorStartIdentityV1 } from "../../agent-runtime/src/codex-executor-bootstrap.js";
import {
	type ConversationDispatchAuthorizationPortV1,
	type ConversationDispatchClaimV1,
	type ConversationRuntimeDispatchRequestV1,
	type ConversationRuntimeEvent,
	ConversationRuntimeHostError,
	type ConversationRuntimeHostPortV1,
	type ConversationRuntimeOperationEventV2,
	createConversationDispatchUseCaseV1,
} from "../../platform-core/src/conversation-dispatch.ts";
import { createConversationEventUseCaseV1 } from "../../platform-core/src/conversation-events.ts";
import { createConversationExecutionUseCaseV1 } from "../../platform-core/src/conversation-execution.ts";
import { FakeConversationRuntimeHostV1 } from "../../platform-core/src/fake-conversation-runtime-host.ts";
import { PostgresAgentManagementTransactionV1 } from "./agent-management.js";
import { PostgresConversationDispatchStoreV1 } from "./conversation-dispatch.ts";
import { StaleDispatchLease } from "./conversation-dispatch-common.js";
import { PostgresConversationEventTransactionV1 } from "./conversation-events.ts";
import { PostgresConversationExecutionTransactionV1 } from "./conversation-execution.ts";
import { PostgresConversationQueryV1 } from "./conversation-query.ts";
import {
	ExternalServiceStore,
	PersonalRuntimeForbidden,
} from "./external-services.js";
import { migratePlatformDatabase } from "./migrate.ts";
import { PostgresOperationsResourceStoreV2 } from "./operations-resource.ts";
import {
	type PostgresTestDatabase,
	startPostgresTestDatabase,
} from "./postgres-test.ts";
import { createPostgresSessionComputeRecoveryReaderV1 } from "./session-compute-recovery.js";
import { startSessionRecoveryWriterObservationV1 } from "./session-recovery-writer-observations.js";
import {
	markSessionSandboxReadyFixture,
	seedSessionSandboxFixture,
} from "./session-sandbox.fixture.ts";
import {
	readClaudePaseoWithdrawalSessionsV1,
	readPaseoStdioWithdrawalSessionsV1,
	readSessionSandboxRuntimeState,
	readSessionSandboxUpgrading,
	requestSessionSandboxResume,
	type SessionSandboxWorkerPolicyV1,
} from "./session-sandbox.ts";
import type { SessionSandboxClaimWaitReasonV1 } from "./session-sandbox-reconciliation.ts";
import { persistSessionSandboxUpgradeIntents } from "./session-sandbox-upgrade.ts";
import {
	PostgresTaskAuthorizationStoreV1,
	TaskAuthorizationStoreError,
} from "./task-authorization.ts";
import { openPostgresWorkloadReconciliationStoreV1 } from "./workload-reconciliation.ts";
import { PostgresWorkspaceCheckpointStoreV1 } from "./workspace-checkpoint-store.js";

let databaseUrl = "";
let client: ReturnType<typeof postgres>;
let testDatabase: PostgresTestDatabase | undefined;
let fixture = 1;

beforeAll(async () => {
	testDatabase = await startPostgresTestDatabase("conversation-dispatch");
	databaseUrl = testDatabase.databaseUrl;
	await migratePlatformDatabase({ databaseUrl });
	client = postgres(databaseUrl, { max: 5, onnotice: () => {} });
}, 120_000);

afterEach(async () => {
	await client.unsafe(
		"drop trigger if exists isolation_confirmation_failure on platform.audit_events",
	);
	await client.unsafe(
		"drop function if exists platform.isolation_confirmation_failure()",
	);
	await client.unsafe(`drop trigger if exists conversation_dispatch_failure
		on platform.conversation_executions`);
	await client.unsafe(
		"drop function if exists platform.conversation_dispatch_failure()",
	);
	await client`truncate platform.task_feedback, platform.conversation_generation_tombstones,
		platform.connection_historical_revocation_receipts,
		platform.connection_manual_installations,
		platform.connection_installation_commands,
		platform.connection_manual_install_permits,
		platform.connection_principal_pin_receipts,
		platform.connection_installation_authorizations,
		platform.session_sandbox_executor_promotions,
		platform.session_sandbox_allocations,
		platform.task_control_records, platform.task_authorization_records,
		platform.file_accesses, platform.files, platform.conversation_events,
		platform.conversation_audit_events, platform.audit_events,
		platform.outbox_items, platform.idempotency_records,
		platform.wecom_conversation_predecessors, platform.conversation_stops, platform.conversation_messages,
		platform.conversation_executions, platform.conversations`;
	await client`truncate platform.platform_applications, platform.agents cascade`;
});

afterAll(async () => {
	await client?.end();
	await testDatabase?.stop();
});

async function seedCapacityAgent(
	agentId = "agent-dispatch",
	maximumConcurrentExecutions = 8,
	sourceKind: "standard" | "custom" = "standard",
) {
	const deployment = workloadDesiredFixture(4, agentId, "internal-only");
	const configuration = {
		schemaVersion: 2,
		agentId,
		revision: 4,
		channels: [],
		channelRevision: "channels-a",
		modelConfiguration:
			sourceKind === "custom"
				? null
				: {
						catalogRevision: "catalog-dispatch",
						options: [
							{
								optionId: "model-option-dispatch",
								endpointId: "endpoint-dispatch",
								modelId: "model-dispatch",
								reasoningLevels: ["medium"],
								credential: {
									secretId: "model-secret-dispatch",
									version: 1,
									isSet: true,
								},
							},
						],
						defaultOptionId: "model-option-dispatch",
						defaultReasoningLevel: "medium",
					},
		secrets: [],
		environment: [],
		source: {
			kind: sourceKind,
			imageDigest: deployment.imageDigest,
			admissionRevision: "admission-a",
			...(sourceKind === "custom"
				? { interactionMode: "platform-adapter" }
				: {
						templateId: "template-dispatch",
						allowedEnvironmentKeys: [],
						allowedSecretKeys: [],
						platformManagedKeys: [],
					}),
			connectionEnabled: false,
		},
	};
	const executionCapacity = {
		schemaVersion: 1,
		imageDigest: deployment.imageDigest,
		resourceProfileRef: deployment.resourceProfileRef,
		resourceConfigurationHash:
			workloadResourceConfigurationHashV1(workloadTestPolicy),
		maximumConcurrentExecutions,
		conformanceEvidenceHash: "c".repeat(64),
	};
	const version = { configuration, deployment, executionCapacity };
	const state = {
		schemaVersion: 1,
		agentId,
		sourceConfigurationRevision: 4,
		sourceLifecycleRevision: 4,
		revision: 4,
		fence: 4,
		phase: "ready",
		candidate: version,
		verified: version,
		verifiedRevision: 4,
		identity: { uid: `workload-${agentId}`, generation: 1 },
		rollback: false,
		failureCode: null,
		attempts: 0,
	};
	await client`insert into platform.agents (id, current_configuration_revision, authorization_revision)
		values (${agentId}, 4, 'authorization-dispatch')
		on conflict (id) do update set authorization_revision = excluded.authorization_revision`;
	await client`insert into platform.agent_applications
		(id, agent_id, applicant_id, name, description, status, trace_id, request_id, submitted_at,
		management_revision, approval_revision, desired_state, service_availability, workload_revision, fence)
		values (${`application-${agentId}`}, ${agentId}, 'owner-a', 'Agent', 'Fixture', 'available',
		'trace-a', 'request-a', now(), 1, 1, 'running', 'ready', 4, 4) on conflict do nothing`;
	await client`insert into platform.workload_reconciliations (agent_id, revision, state, registered_pod_uid, next_attempt_at)
		values (${agentId}, 4, ${client.json(state)}, 'managed-host-pod-a', now()) on conflict do nothing`;
	return state;
}

/**
 * ADR-0028：写入一个只改渠道的配置修订 5，它继承 Workload 已验证的 Runtime 修订 4。
 * `runtime` 为 true 时改写一个 Runtime 输入，修订 5 本身成为 Runtime 修订。
 */
async function reviseConfiguration(
	agentId = "agent-dispatch",
	{ runtime = false } = {},
) {
	const [workload] = await client<{ configuration: Record<string, unknown> }[]>`
		select state->'verified'->'configuration' as configuration
		from platform.workload_reconciliations where agent_id = ${agentId}`;
	const verified = workload?.configuration;
	if (!verified) throw new Error("Expected a verified Workload");
	await client`insert into platform.agent_configuration_revisions
		(agent_id, revision, source_reference, created_at, configuration)
		values (${agentId}, 4, 'revision-test-source', now(), ${client.json(verified as Parameters<typeof client.json>[0])})
		on conflict do nothing`;
	const next = {
		...verified,
		revision: 5,
		...(runtime
			? { environment: [{ name: "LOG_LEVEL", value: "debug" }] }
			: {
					channels: [
						{ kind: "wecom_bot", bindingReference: "binding-dispatch" },
					],
					channelRevision: "channels-b",
				}),
	};
	await client`insert into platform.agent_configuration_revisions
		(agent_id, revision, runtime_revision, source_reference, created_at, configuration)
		values (${agentId}, 5, ${runtime ? 5 : 4}, 'revision-test-source', now(), ${client.json(next as Parameters<typeof client.json>[0])})`;
	await client`update platform.agents set current_configuration_revision = 5 where id = ${agentId}`;
}

async function seed(
	operation:
		| "conversation.turn.submit.v1"
		| "conversation.turn.regenerate.v1"
		| "conversation.turn.supplement.v1"
		| "conversation.turn.stop.v1" = "conversation.turn.submit.v1",
	options: {
		executionStatus?:
			| "waiting"
			| "submitted"
			| "processing"
			| "unknown"
			| "completed";
		executionFence?: number;
		hostSessionRef?: string | null;
		legacySelection?: boolean;
		agentId?: string;
		channel?: "web" | "api:user" | "api:application";
	} = {},
) {
	const agentId = options.agentId ?? "agent-dispatch";
	const channel = options.channel ?? "web";
	const principalKind = channel === "api:application" ? "application" : "user";
	await seedCapacityAgent(agentId);
	const suffix = fixture++;
	const conversationId = `conversation-dispatch-${suffix}`;
	const executionId = `execution-dispatch-${suffix}`;
	const messageId = `message-dispatch-${suffix}`;
	const stopRequestId = `stop-dispatch-${suffix}`;
	const turnId = `turn-dispatch-${suffix}`;
	const itemId =
		operation === "conversation.turn.stop.v1"
			? `conversation:stop:${stopRequestId}`
			: operation === "conversation.turn.regenerate.v1"
				? `conversation:regenerate:${executionId}`
				: operation === "conversation.turn.supplement.v1"
					? `conversation:supplement:${messageId}`
					: `conversation:turn:${executionId}`;
	const executionStatus = options.executionStatus ?? "submitted";
	const executionFence = options.executionFence ?? 0;
	const taskWaitOrder = executionStatus === "waiting" ? suffix : null;
	const taskWaitDeadline =
		taskWaitOrder === null ? null : new Date(Date.now() + 60_000);
	await client`
		insert into platform.conversations
			(id, agent_id, actor_id, principal_type, channel_id, status, session_generation,
			 host_session_ref, authorization_revision, last_conversation_cursor,
			 created_at, updated_at)
		values
			(${conversationId}, ${agentId}, 'actor-dispatch', ${principalKind}, ${channel},
			 ${executionStatus === "completed" ? "ready" : "active"}, 1,
			 ${options.hostSessionRef ?? null}, 'authorization-dispatch', 0,
			 now(), now())
	`;
	await client`
		insert into platform.conversation_executions
			(execution_id, conversation_id, agent_id, actor_id, principal_type, channel_id, turn_id,
			 status, task_wait_order, task_wait_deadline, session_generation, delivery_fence, authorization_revision,
			 model_configuration_revision, model_option_id, reasoning_level,
			 created_at, updated_at)
		values
			(${executionId}, ${conversationId}, ${agentId}, 'actor-dispatch', ${principalKind},
			 ${channel}, ${turnId}, ${executionStatus}, ${taskWaitOrder},
			${taskWaitDeadline},
			 1, ${executionFence},
			 'authorization-dispatch', ${options.legacySelection ? null : 4},
			 ${options.legacySelection ? null : "model-option-dispatch"},
			 ${options.legacySelection ? null : "medium"},
			 now(), now())
	`;
	if (operation !== "conversation.turn.stop.v1") {
		await client`
			insert into platform.conversation_messages
				(message_id, conversation_id, actor_id, role, text, execution_id,
				 status, created_at, updated_at)
			values
				(${messageId}, ${conversationId}, 'actor-dispatch', 'user',
				 'bounded dispatch fixture', ${executionId}, 'submitted', now(), now())
		`;
	} else {
		await client`
			insert into platform.conversation_stops
				(execution_id, stop_request_id, status, created_at, updated_at)
			values (${executionId}, ${stopRequestId}, 'submitted', now(), now())
		`;
	}
	const payload =
		operation === "conversation.turn.stop.v1"
			? {
					schemaVersion: 1,
					conversationId,
					executionId,
					sessionGeneration: 1,
					stopRequestId,
				}
			: {
					schemaVersion: 1,
					conversationId,
					executionId,
					messageId,
					turnId,
					sessionGeneration: 1,
					...(options.legacySelection
						? {}
						: {
								modelConfigurationRevision: 4,
								modelOptionId: "model-option-dispatch",
								reasoningLevel: "medium",
							}),
				};
	await client`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 available_at, created_at, updated_at)
		values
			(${itemId}, 'conversation', ${conversationId}, ${operation},
			 ${client.json(payload)}, 'trace-dispatch', 'request-dispatch',
			 now(), now(), now())
	`;
	if (
		executionStatus === "submitted" &&
		options.hostSessionRef === undefined &&
		!options.legacySelection &&
		(channel === "web" ||
			channel === "api:user" ||
			channel === "api:application")
	) {
		const personal = channel === "web" || channel === "api:user";
		const purpose = personal ? "personal" : "agent-default";
		const subjectId = personal ? "actor-dispatch" : agentId;
		const keyId = `seed-key:${purpose}:${subjectId}`;
		await client`insert into platform.relay_key_subjects
			(purpose, subject_id, last_version, current_version)
			values (${purpose}, ${subjectId}, 1, 1)
			on conflict (purpose, subject_id) do nothing`;
		await client`insert into platform.relay_key_versions
			(purpose, subject_id, key_version, key_id, ciphertext)
			values (${purpose}, ${subjectId}, 1, ${keyId},
				${client.json({ purpose, subjectId, keyId, keyVersion: 1 })})
			on conflict (purpose, subject_id, key_version) do nothing`;
		const [persistedKey] = await client<{ key_id: string }[]>`
			select key_id from platform.relay_key_versions
			where purpose = ${purpose} and subject_id = ${subjectId} and key_version = 1
		`;
		if (!persistedKey) throw new Error("Expected dispatch fixture relay key");
		await client`insert into platform.task_authorization_records(id, execution_id, boundary)
			values (${`authorization-${executionId}`}, ${executionId}, ${client.json({
				schemaVersion: 1,
				principal: {
					kind: channel === "api:application" ? "application" : "user",
					id: "actor-dispatch",
				},
				agentId,
				channelId: channel,
				identityRevision: "identity-dispatch",
				agentAuthorizationRevision: "authorization-dispatch",
				accessSources:
					channel === "web"
						? [{ kind: "user", userId: "actor-dispatch" }]
						: [{ kind: "api-use", useGrantRevision: "use-dispatch" }],
			})}) on conflict (execution_id) do nothing`;
		await client`update platform.conversation_executions set
			execution_source=${channel === "web" ? "web" : "platform-api"},
			relay_key_purpose=${purpose}, relay_key_subject_id=${subjectId},
			relay_key_id=${persistedKey.key_id}, relay_key_version=1
			where execution_id=${executionId}`;
	}
	await seedSessionSandboxFixture(client, conversationId);
	return {
		conversationId,
		executionId,
		messageId,
		stopRequestId,
		turnId,
		itemId,
	};
}

async function seedStop(work: Awaited<ReturnType<typeof seed>>) {
	await client`
		insert into platform.conversation_stops
			(execution_id, stop_request_id, status, created_at, updated_at)
		values (${work.executionId}, ${work.stopRequestId}, 'submitted', now(), now())
	`;
	await client`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 available_at, created_at, updated_at)
		values
			(${`conversation:stop:${work.stopRequestId}`}, 'conversation',
			 ${work.conversationId}, 'conversation.turn.stop.v1', ${client.json({
					schemaVersion: 1,
					conversationId: work.conversationId,
					executionId: work.executionId,
					sessionGeneration: 1,
					stopRequestId: work.stopRequestId,
				})}, 'trace-stop-dispatch', 'request-stop-dispatch', now(), now(), now())
	`;
}

async function expectPlatformCancellationEvent(
	work: Awaited<ReturnType<typeof seed>>,
) {
	const events = await client`
		select event.event_type, event.event_payload, event.source,
			event.runtime_cursor, event.adapter_event_key,
			event.sequence = execution.last_event_sequence as last_sequence,
			event.conversation_cursor = conversation.last_conversation_cursor
				as last_cursor
		from platform.conversation_events event
		join platform.conversation_executions execution
			on execution.execution_id = event.execution_id
		join platform.conversations conversation
			on conversation.id = event.conversation_id
		where event.execution_id = ${work.executionId}
	`;
	expect(events).toEqual([
		{
			event_type: "execution.status",
			event_payload: { type: "execution.status", status: "cancelled" },
			source: "platform",
			runtime_cursor: null,
			adapter_event_key: expect.stringMatching(/^platform:/),
			last_sequence: true,
			last_cursor: true,
		},
	]);
}

async function seedSupplement(work: Awaited<ReturnType<typeof seed>>) {
	const messageId = `supplement-${work.messageId}`;
	await client`
		insert into platform.conversation_messages
			(message_id, conversation_id, actor_id, role, text, execution_id,
			 status, created_at, updated_at)
		values (${messageId}, ${work.conversationId}, 'actor-dispatch', 'user',
			'pending supplement', ${work.executionId}, 'submitted', now(), now())
	`;
	await client`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 available_at, created_at, updated_at)
		values (${`conversation:supplement:${messageId}`}, 'conversation',
			${work.conversationId}, 'conversation.turn.supplement.v1', ${client.json({
				schemaVersion: 1,
				conversationId: work.conversationId,
				executionId: work.executionId,
				messageId,
				turnId: work.turnId,
				sessionGeneration: 1,
				modelConfigurationRevision: 4,
				modelOptionId: "model-option-dispatch",
				reasoningLevel: "medium",
			})}, 'trace-supplement-dispatch', 'request-supplement-dispatch',
			now(), now(), now())
	`;
	return messageId;
}

function open() {
	return new PostgresConversationDispatchStoreV1({ databaseUrl });
}

async function waitForAvailableItem(itemId: string) {
	// The application and container DB clocks can differ; wait for the real scheduler fact.
	await expect
		.poll(
			async () => {
				const [row] = await client<
					{ available: boolean }[]
				>`select available_at <= clock_timestamp() as available from platform.outbox_items where id = ${itemId}`;
				return row?.available;
			},
			{ timeout: 1000, interval: 10 },
		)
		.toBe(true);
}

async function admitNative(
	kind: "command" | "skill",
	parameters = kind === "command" ? "" : "summary",
) {
	const work = await seed("conversation.turn.submit.v1", {
		executionStatus: "completed",
		hostSessionRef: "native-host",
	});
	const state = await seedCapacityAgent();
	await client`insert into platform.agent_configuration_revisions
		(agent_id, revision, source_reference, configuration, created_at)
		values ('agent-dispatch', 4, 'native-fixture', ${client.json(state.verified.configuration)}, now())`;
	await client`insert into platform.agent_availability (agent_id, target_type, target_id)
		values ('agent-dispatch', 'user', 'actor-dispatch')`;
	await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
		values ('agent-dispatch', 'owner-a', now())`;
	await client`insert into platform.relay_key_subjects (purpose, subject_id, last_version, current_version)
		values ('personal', 'actor-dispatch', 1, 1) on conflict do nothing`;
	await client`insert into platform.relay_key_versions (purpose, subject_id, key_version, key_id, ciphertext)
		values ('personal', 'actor-dispatch', 1, 'native-fixture-key',
		${client.json({ purpose: "personal", subjectId: "actor-dispatch", keyId: "native-fixture-key", keyVersion: 1 })}) on conflict do nothing`;
	const authority: ConversationExecutionAuthorityV1 = {
		schemaVersion: 1,
		actorId: "actor-dispatch",
		agentId: "agent-dispatch",
		channelId: "web",
		authorizationRevision: "authorization-dispatch",
		supportsSupplementaryInstruction: false,
		taskBoundary: {
			schemaVersion: 1,
			principal: { kind: "user", id: "actor-dispatch" },
			agentId: "agent-dispatch",
			channelId: "web",
			identityRevision: "identity-dispatch",
			agentAuthorizationRevision: "authorization-dispatch",
			accessSources: [{ kind: "user", userId: "actor-dispatch" }],
		},
	};
	const transaction = new PostgresConversationExecutionTransactionV1({
		databaseUrl,
		confirmSavedPersonalRelayKey: async () => true,
		userDirectory: {
			async resolveUser(userId) {
				return {
					schemaVersion: 1,
					userId,
					accountStatus: "active",
					organizationIds: [],
					authorizationRevision: "identity-dispatch",
				};
			},
		},
	});
	try {
		const admission = createNativeCapabilityAdmissionUseCaseV1({
			authorization: {
				async authorize() {
					return { outcome: "allowed", authority };
				},
			},
			transaction,
			metadata: new FakeNativeCapabilityMetadataRevalidationV1({
				hostScopeRef: "native-host",
				projection: {
					selector: kind === "command" ? "commands" : "skills",
					revision: "b".repeat(64),
					capabilities: [
						{
							id: "a".repeat(64),
							kind,
							name: "native-fixture",
							description: "Controlled native dispatch fixture",
							source: { name: "runtime", version: "1.0.0" },
							availability: kind === "command" ? "available" : "discovered",
						},
					],
				},
			}),
		});
		const accepted = await admission.admit({
			schemaVersion: 1,
			conversationId: work.conversationId,
			capabilityId: "a".repeat(64),
			directoryRevision: "b".repeat(64),
			parameters,
			idempotencyKey: "native-admit",
			requestId: "native-admit",
			traceId: "native-admit",
		});
		expect(accepted.outcome).toBe("accepted");
		if (accepted.outcome !== "accepted")
			throw new Error("Expected native admission");
		await waitForAvailableItem(accepted.plan.outbox.id);
		return { ...accepted.plan, authority };
	} finally {
		await transaction.close();
	}
}

async function claim(
	itemId: string,
	workerId = "worker-1",
	leaseDurationMs = 30_000,
) {
	const store = open();
	const decision = await store.claim({
		schemaVersion: 1,
		itemId,
		workerId,
		leaseDurationMs,
	});
	return { store, decision };
}

async function dispatchState(work: { itemId: string; executionId: string }) {
	const [state] = await client`
		select o.status, o.delivery_fence::int as outbox_fence,
			e.status as execution_status,
			e.delivery_fence::int as execution_fence
		from platform.outbox_items o
		join platform.conversation_executions e
			on e.execution_id = ${work.executionId}
		where o.id = ${work.itemId}
	`;
	return state;
}

describe("PostgreSQL Conversation dispatch Store", () => {
	it.each([
		"conversation.turn.submit.v1",
		"conversation.turn.regenerate.v1",
	] as const)(
		"holds %s behind its durable WeCom predecessor",
		async (operation) => {
			const predecessor = await seed("conversation.turn.submit.v1", {
				executionStatus: "processing",
			});
			const current = await seed(operation, {
				executionStatus: "submitted",
			});
			await client`
			insert into platform.wecom_conversation_predecessors
				(conversation_id, predecessor_execution_id, created_at)
			values (${current.conversationId}, ${predecessor.executionId}, now())`;
			const independent = await seed();
			await waitForAvailableItem(current.itemId);
			const { store, decision } = await claim(current.itemId);
			try {
				expect(decision).toEqual({ outcome: "busy" });
				const eligible = await store.findDispatchable({ limit: 10 });
				expect(eligible.map((row) => row.itemId)).not.toContain(current.itemId);
				expect(eligible.map((row) => row.itemId)).toContain(independent.itemId);
				await client`update platform.conversation_executions set status='completed'
				where execution_id=${predecessor.executionId}`;
				expect(
					(await store.findDispatchable({ limit: 10 })).map(
						(row) => row.itemId,
					),
				).toContain(current.itemId);
				expect(
					await store.claim({
						schemaVersion: 1,
						itemId: current.itemId,
						workerId: "next-worker",
						leaseDurationMs: 30000,
					}),
				).toMatchObject({ outcome: "claimed" });
			} finally {
				await store.close();
			}
		},
	);

	it("pins the original checkpoint sequence before dispatch and holds a Host terminal response until it is saved", async () => {
		const work = await seed();
		await client`update platform.session_sandbox_allocations
			set workspace_storage = 'checkpoint' where conversation_id = ${work.conversationId}`;
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			await expect(
				client`select required_checkpoint_sequence::int as sequence
					from platform.conversation_executions where execution_id = ${work.executionId}`,
			).resolves.toEqual([{ sequence: 1 }]);
			expect(
				await store.recordRuntimeResponse({
					claim: decision.claim,
					hostSessionRef: "checkpoint-host",
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
				}),
			).toBe(false);
			expect((await dispatchState(work))?.execution_status).toBe("unknown");
			const admission = await store.readWorkspaceCheckpointDispatch(
				decision.claim,
			);
			if (!admission) throw new Error("Expected checkpoint authority");
			const checkpoints = new PostgresWorkspaceCheckpointStoreV1(databaseUrl);
			try {
				const request = {
					sessionId: work.conversationId,
					purpose: "round" as const,
					operationId: admission.operationId,
					authorize: () => true,
				};
				const part = { sizeBytes: 4, sha256: "a".repeat(64) };
				const reserved = await checkpoints.reserve(
					request,
					{ kind: "full", baseSequence: 0, workspaceBytes: 4, parts: [part] },
					{ maxDeltas: 2, maxDeltaBytes: 1024, maxPartBytes: 1024 },
				);
				if (reserved?.outcome !== "upload" || !reserved.intent.parts[0])
					throw new Error("Expected a checkpoint part");
				expect(
					await checkpoints.recordPart(
						request,
						0,
						reserved.intent.parts[0].objectRef,
						{
							...part,
							mediaType: "application/octet-stream",
							etag: "fake-etag",
							version: "fixed-version",
						},
					),
				).toBe(true);
				await expect(
					checkpoints.confirm(request, async () => true),
				).resolves.toEqual({ outcome: "saved", sequence: 1 });
				await expect(
					store.recordRuntimeResponse({
						claim: decision.claim,
						hostSessionRef: "checkpoint-host",
						transition: {
							executionStatus: "completed",
							conversationStatus: "ready",
						},
					}),
				).resolves.toBe(true);
			} finally {
				await checkpoints.close();
			}
		} finally {
			await store.close();
		}
	});

	it("publishes the original Host result with an unsaved notice only for a confirmed over-limit measurement", async () => {
		const work = await seed();
		await client`update platform.session_sandbox_allocations
			set workspace_storage = 'checkpoint' where conversation_id = ${work.conversationId}`;
		const { store, decision } = await claim(work.itemId);
		const checkpoints = new PostgresWorkspaceCheckpointStoreV1(databaseUrl);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			const owned = decision.claim;
			expect(
				await store.prepareRuntimeDispatch({
					claim: owned,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const admission = await store.readWorkspaceCheckpointDispatch(owned);
			if (!admission) throw new Error("Expected original checkpoint authority");
			const terminal = () =>
				store.recordRuntimeResponse({
					claim: owned,
					hostSessionRef: "checkpoint-host",
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
				});
			const request = {
				sessionId: work.conversationId,
				operationId: admission.operationId,
				purpose: "round" as const,
				authorize: () => true,
			};
			const limits = { maxDeltas: 3, maxDeltaBytes: 1024, maxPartBytes: 1024 };
			const atLimit = 10 * 1024 ** 3;
			await expect(
				checkpoints.reserve(
					request,
					{
						kind: "over_limit",
						baseSequence: 0,
						workspaceBytes: atLimit,
					},
					limits,
				),
			).resolves.toEqual({ outcome: "invalid" });
			await expect(terminal()).resolves.toBe(false);
			await expect(
				checkpoints.reserve(
					request,
					{
						kind: "over_limit",
						baseSequence: 0,
						workspaceBytes: atLimit + 1,
					},
					limits,
				),
			).resolves.toEqual({ outcome: "over_limit", sequence: 1 });
			await expect(terminal()).resolves.toBe(true);
			await expect(terminal()).resolves.toBe(true);
			expect((await dispatchState(work))?.execution_status).toBe("completed");
			await expect(client`select event_payload->>'summary' as notice
				from platform.conversation_events where execution_id=${work.executionId} and event_type='execution.detail'`).resolves.toEqual(
				[{ notice: "本轮改动未保存" }],
			);
			await expect(client`select checkpoint_state->'current' as current
				from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`).resolves.toEqual(
				[{ current: null }],
			);
			const runtimeEventId = randomUUID();
			await client`insert into platform.conversation_events
				(event_id, conversation_id, execution_id, adapter_event_key, sequence, conversation_cursor,
				 event_type, event_payload, event_digest, source, runtime_cursor, occurred_at)
				values (${runtimeEventId}, ${work.conversationId}, ${work.executionId},
					'platform:workspace-checkpoint-over-limit', 2, 2, 'execution.detail',
					'{"type":"execution.detail","category":"status","summary":"本轮改动未保存"}',
					${"a".repeat(64)}, 'runtime', 'runtime-cursor', now())`;
			const query = new PostgresConversationQueryV1({ databaseUrl });
			try {
				const detail = await query.getExecution(
					{ actorId: owned.actorId, channelId: owned.channelId },
					work.conversationId,
					work.executionId,
				);
				expect(detail?.events).toHaveLength(2);
				expect(
					detail?.events.filter((event) => event.workspaceCheckpointOverLimit),
				).toHaveLength(1);
				expect(
					detail?.events.find((event) => event.eventId === runtimeEventId)
						?.workspaceCheckpointOverLimit,
				).toBeUndefined();
				if (!detail) throw new Error("Expected execution detail");
				expect(projectConversationExecutionV1(detail).processSummary).toEqual([
					expect.objectContaining({
						kind: "agent_summary",
						summary: "本轮改动未保存",
					}),
				]);
			} finally {
				await query.close();
			}
		} finally {
			await checkpoints.close();
			await store.close();
		}
	});

	it("pins the registered managed instance on first dispatch and rejects a late registration after replacement", async () => {
		const work = await seed();
		const { store, decision } = await claim(work.itemId);
		const authority = new PostgresTaskAuthorizationStoreV1({ databaseUrl });
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			const [target] =
				await client`select registration, xmin::text as version from platform.runtime_target_registrations where agent_id='agent-dispatch' and source='managed'`;
			if (!target) throw new Error("Expected a managed registration");
			expect(target.registration).toMatchObject({
				schemaVersion: 1,
				deviceRef: "agent-dispatch",
				runtimeRef: "agent-dispatch",
				instance: { uid: "workload-agent-dispatch", generation: 1 },
			});
			const publish = () =>
				client`select platform.register_runtime_target_v1('agent-dispatch','managed',${client.json(target.registration)}) as accepted`;
			await expect(Promise.all([publish(), publish()])).resolves.toEqual([
				[{ accepted: true }],
				[{ accepted: true }],
			]);
			await expect(
				client`select xmin::text as version from platform.runtime_target_registrations where agent_id='agent-dispatch' and source='managed'`,
			).resolves.toEqual([{ version: target.version }]);
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			await expect(
				client`select managed_runtime_target from platform.conversation_executions where execution_id=${work.executionId}`,
			).resolves.toEqual([
				{
					managed_runtime_target: {
						registration: target.registration,
						sessionPodUid: expect.stringContaining("Pod"),
					},
				},
			]);
			await client`update platform.workload_reconciliations set registered_pod_uid='managed-host-pod-b' where agent_id='agent-dispatch'`;
			await expect(publish()).resolves.toEqual([{ accepted: false }]);
			await expect(
				authority.readExecution(work.executionId),
			).resolves.toMatchObject({ staleManagedRegistration: true });
			const next = await seed();
			const second = await claim(next.itemId);
			try {
				if (second.decision.outcome !== "claimed")
					throw new Error("Expected a claim on the replacement");
				expect(
					await second.store.prepareRuntimeDispatch({
						claim: second.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				await expect(
					client`select managed_runtime_target#>>'{registration,podUid}' as pod from platform.conversation_executions where execution_id=${next.executionId}`,
				).resolves.toEqual([{ pod: "managed-host-pod-b" }]);
			} finally {
				await second.store.close();
			}
		} finally {
			await authority.close();
			await store.close();
		}
	});

	it("reclaims a provably unsent managed Task on the replacement without moving an accepted Task", async () => {
		const work = await seed();
		const first = await claim(work.itemId);
		try {
			if (first.decision.outcome !== "claimed")
				throw new Error("Expected a claim");
			const original = first.decision.claim;
			expect(
				await first.store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await first.store.releaseUnsentDispatch({
					claim: original,
					retryDelayMs: 0,
					errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
				}),
			).toBe(true);
			await client`update platform.workload_reconciliations set registered_pod_uid='managed-host-pod-b' where agent_id='agent-dispatch'`;
			const retry = await first.store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "replacement-worker",
				leaseDurationMs: 30_000,
			});
			if (retry.outcome !== "claimed")
				throw new Error("Expected the original Task to be reclaimed");
			expect(
				await first.store.prepareRuntimeDispatch({
					claim: retry.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const target = () =>
				client`select managed_runtime_target#>>'{registration,podUid}' as pod from platform.conversation_executions where execution_id=${work.executionId}`;
			await expect(target()).resolves.toEqual([{ pod: "managed-host-pod-b" }]);
			// An accepted operation on the same lease cannot be released by a late unsent result.
			await client`update platform.conversation_executions set accepted_original_host_session_ref='accepted-host' where execution_id=${work.executionId}`;
			expect(
				await first.store.releaseUnsentDispatch({
					claim: retry.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
				}),
			).toBe(false);
			await expect(target()).resolves.toEqual([{ pod: "managed-host-pod-b" }]);
		} finally {
			await first.store.close();
		}
	});

	it("repins an explicitly unsent checkpoint Execution to the replacement fence and current base", async () => {
		const work = await seed();
		await client`update platform.session_sandbox_allocations set workspace_storage='checkpoint'
			where conversation_id=${work.conversationId}`;
		const first = await claim(work.itemId);
		const checkpoints = new PostgresWorkspaceCheckpointStoreV1(databaseUrl);
		try {
			if (first.decision.outcome !== "claimed")
				throw new Error("Expected a claim");
			const original = first.decision.claim;
			expect(
				await first.store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const previous =
				await first.store.readWorkspaceCheckpointDispatch(original);
			if (!previous)
				throw new Error("Expected the original checkpoint binding");
			expect(previous).toMatchObject({ sequence: 1, baseSequence: 0 });
			expect(
				await first.store.releaseUnsentDispatch({
					claim: original,
					retryDelayMs: 0,
					errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
				}),
			).toBe(true);
			await client`update platform.session_sandbox_allocations
				set resource_fence=resource_fence+1, checkpoint_last_sequence=2,
					checkpoint_state='{"current":{"sequence":2,"chain":[]}}'
				where conversation_id=${work.conversationId}`;
			const retry = await first.store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "replacement",
				leaseDurationMs: 30_000,
			});
			if (retry.outcome !== "claimed") throw new Error("Expected a new claim");
			expect(retry.claim.executionId).toBe(original.executionId);
			expect(
				await first.store.prepareRuntimeDispatch({
					claim: retry.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const fresh = await first.store.readWorkspaceCheckpointDispatch(
				retry.claim,
			);
			if (!fresh)
				throw new Error("Expected checkpoint authority for the retry");
			expect(fresh).toMatchObject({ sequence: 3, baseSequence: 2 });
			expect(fresh.operationId).not.toBe(previous.operationId);
			const scope = {
				sessionId: work.conversationId,
				purpose: "round" as const,
				authorize: () => true,
			};
			expect(
				await checkpoints.isCurrent({
					...scope,
					operationId: previous.operationId,
				}),
			).toBe(false);
			expect(
				await checkpoints.isCurrent({
					...scope,
					operationId: fresh.operationId,
				}),
			).toBe(true);
		} finally {
			await checkpoints.close();
			await first.store.close();
		}
	});

	it("withdraws a managed registration before a claimed task can be sent", async () => {
		const work = await seed();
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await client`update platform.workload_reconciliations set state=jsonb_set(state,'{phase}','"observing"') where agent_id='agent-dispatch'`;
			await expect(
				client`select registration from platform.runtime_target_registrations where agent_id='agent-dispatch'`,
			).resolves.toEqual([]);
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe("capacity_unavailable");
			expect((await dispatchState(work))?.execution_status).toBe("submitted");
		} finally {
			await store.close();
		}
	});

	it.each([
		{ label: "empty command", kind: "command" as const, parameters: "" },
		{
			label: "1025 byte Skill",
			kind: "skill" as const,
			parameters: "a".repeat(1025),
		},
		{
			label: "16384 UTF-8 byte Skill",
			kind: "skill" as const,
			parameters: "é".repeat(8192),
		},
	])(
		"dispatches an admitted $label from PostgreSQL through Core to Runtime",
		async ({ kind, parameters }) => {
			const plan = await admitNative(kind, parameters);
			const store = open();
			const transaction = new PostgresConversationEventTransactionV1({
				databaseUrl,
			});
			const events = createConversationEventUseCaseV1({ transaction });
			const delivered: ConversationRuntimeDispatchRequestV1[] = [];
			const runtimeHost = new FakeConversationRuntimeHostV1();
			runtimeHost.dispatch = async (request) => {
				delivered.push(request);
				return {
					schemaVersion: 1,
					hostSessionRef: "native-host",
					operationId: request.executionId,
					result: { outcome: "accepted", status: "running" },
				};
			};
			runtimeHost.setEvents([
				{
					schemaVersion: 1,
					type: "completed",
					executionId: plan.executionId,
					adapterEventKey: "native-parameters-completed",
					cursor: "native-parameters-completed",
					occurredAt: new Date().toISOString(),
					payload: { status: "completed" },
				},
			]);
			const useCase = createConversationDispatchUseCaseV1({
				store,
				events,
				runtimeHost,
				authorization: isolationAuthorization,
			});
			try {
				expect(
					await useCase.dispatch({
						schemaVersion: 1,
						itemId: plan.outbox.id,
						workerId: "native-parameters-worker",
					}),
				).toMatchObject({ outcome: "accepted" });
				expect(delivered).toHaveLength(1);
				expect(delivered[0]).toMatchObject({
					operation: "native-capability.invoke",
					nativeCapability: {
						parameters,
						parametersDigest: plan.parametersDigest,
					},
					executionId: plan.executionId,
					conversationId: plan.conversationId,
				});
				expect(
					await dispatchState({
						itemId: plan.outbox.id,
						executionId: plan.executionId,
					}),
				).toMatchObject({
					status: "succeeded",
					execution_status: "completed",
					outbox_fence: 1,
					execution_fence: 1,
				});
			} finally {
				await store.close();
				await transaction.close();
			}
		},
	);

	it.each(["command", "skill"] as const)(
		"authorizes and pins admitted native %s through real Store claims",
		async (kind) => {
			const plan = await admitNative(kind);
			const { store, decision } = await claim(plan.outbox.id);
			const authorization = new PostgresTaskAuthorizationStoreV1({
				databaseUrl,
			});
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected native claim");
				const owned = decision.claim;
				expect(owned.executionDeliveryFence).toBe(owned.deliveryFence);
				expect(owned).toMatchObject({
					executionSource: "web",
					relayKeyBinding: { purpose: "personal", subjectId: "actor-dispatch" },
					modelConfigurationRevision: kind === "skill" ? 4 : null,
					modelOptionId: kind === "skill" ? "model-option-dispatch" : null,
					reasoningLevel: kind === "skill" ? "medium" : null,
					input: null,
				});
				const before = await store.readRuntimeState({ claim: owned });
				expect(before).toMatchObject({
					executionStatus: "submitted",
					hostSessionRef: "native-host",
					originalOperationDigest: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
				});
				const runtimeAuthorization = createTaskRuntimeAuthorizationUseCaseV1({
					workerId: owned.leaseOwner,
					readRuntimeState: (claim) => store.readRuntimeState({ claim }),
					readAuthorization: (executionId) =>
						authorization.readExecution(executionId),
					async resolveCurrentUser(userId) {
						return {
							schemaVersion: 1,
							userId,
							accountStatus: "active",
							organizationIds: [],
							authorizationRevision: "identity-dispatch",
						};
					},
					async recordControl(input) {
						if (
							input.reason === "browser_handoff" ||
							input.reason === "browser_side_effect"
						)
							throw new Error("Unexpected browser control");
						return authorization.recordControl({
							...input,
							reason: input.reason,
						});
					},
				});
				await expect(
					runtimeAuthorization.authorizeClaim(
						owned,
						new AbortController().signal,
					),
				).resolves.toMatchObject({
					outcome: "allowed",
					context: { kind: "business" },
				});
				await expect(
					store.prepareRuntimeDispatch({
						claim: owned,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(true);
				const prepared = await store.readRuntimeState({ claim: owned });
				expect(prepared).toMatchObject({
					executionStatus: "unknown",
					runtimeSubmitProtocol: "v4",
					originalSubmitHostSessionRef: "native-host",
					originalOperationDigest: before?.originalOperationDigest,
				});
				await expect(
					store.recordRuntimeResponse({
						claim: owned,
						hostSessionRef: "native-host",
						originalOperationAccepted: true,
						transition: {
							executionStatus: "processing",
							conversationStatus: "active",
						},
					}),
				).resolves.toBe(true);
				const record = await authorization.readExecution(owned.executionId);
				if (!record) throw new Error("Expected native task boundary");
				const stopTransaction = new PostgresConversationExecutionTransactionV1({
					databaseUrl,
				});
				try {
					const commands = createConversationExecutionUseCaseV1({
						transaction: stopTransaction,
						authorization: {
							async authorize() {
								return { outcome: "allowed", authority: plan.authority };
							},
						},
					});
					await expect(
						commands.stop({
							schemaVersion: 1,
							command: "stop",
							conversationId: owned.conversationId,
							targetExecutionId: owned.executionId,
							idempotencyKey: "native-stop",
							requestId: "native-stop",
							traceId: "native-stop",
						}),
					).resolves.toMatchObject({ outcome: "accepted" });
				} finally {
					await stopTransaction.close();
				}
				await authorization.recordControl({
					executionId: owned.executionId,
					authorizationRecordId: record.authorizationRecordId,
					reason: "stop",
					workerId: owned.leaseOwner,
					requestId: "native-stop",
					traceId: "native-stop",
				});
				const [stop] = await client<
					{ stop_request_id: string }[]
				>`select stop_request_id from platform.conversation_stops where execution_id = ${owned.executionId}`;
				if (!stop) throw new Error("Expected native stop");
				await waitForAvailableItem(`conversation:stop:${stop.stop_request_id}`);
				const stopClaim = await store.claim({
					schemaVersion: 1,
					itemId: `conversation:stop:${stop.stop_request_id}`,
					workerId: "stop-worker",
					leaseDurationMs: 30_000,
				});
				expect(stopClaim.outcome).toBe("claimed");
				if (stopClaim.outcome !== "claimed")
					throw new Error("Expected native stop claim");
				expect(
					await store.readRuntimeState({ claim: stopClaim.claim }),
				).toMatchObject({
					originalOperationDigest: before?.originalOperationDigest,
					stopPending: true,
					runtimeSubmitProtocol: "v4",
				});
				await client`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${owned.itemId}`;
				const recovery = await store.claim({
					schemaVersion: 1,
					itemId: owned.itemId,
					workerId: "recovery-worker",
					leaseDurationMs: 30_000,
				});
				if (recovery.outcome !== "claimed")
					throw new Error("Expected native recovery claim");
				expect(recovery.claim.executionDeliveryFence).toBeGreaterThan(
					owned.executionDeliveryFence,
				);
				await expect(
					store.prepareRuntimeDispatch({
						claim: recovery.claim,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(true);
				expect(
					await store.readRuntimeState({ claim: recovery.claim }),
				).toMatchObject({
					originalOperationDigest: before?.originalOperationDigest,
				});
				expect(await store.readRuntimeState({ claim: owned })).toBeNull();
				await expect(
					store.retry({
						claim: recovery.claim,
						retryDelayMs: 0,
						errorCode: "NATIVE_RECOVERY_PENDING",
						transition: {},
					}),
				).resolves.toBe(true);
				await client`update platform.agent_applications set status = 'stopped', desired_state = 'stopped', service_availability = null where agent_id = ${owned.agentId}`;
				await client`update platform.session_sandbox_allocations set status = 'unknown', desired_state = 'stopped' where conversation_id = ${owned.conversationId}`;
				expect(await store.findDispatchable({ limit: 20 })).toContainEqual({
					itemId: owned.itemId,
					operation: owned.operation,
				});
				const stoppedRecovery = await store.claim({
					schemaVersion: 1,
					itemId: owned.itemId,
					workerId: "stopped-recovery-worker",
					leaseDurationMs: 30_000,
				});
				if (stoppedRecovery.outcome !== "claimed")
					throw new Error("Expected stopped native recovery claim");
				expect(
					await store.readRuntimeState({ claim: stoppedRecovery.claim }),
				).toMatchObject({
					originalOperationDigest: before?.originalOperationDigest,
				});
				await expect(
					store.prepareRuntimeDispatch({
						claim: stoppedRecovery.claim,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(true);
			} finally {
				await authorization.close();
				await store.close();
			}
		},
	);

	it("reclaims the committed private Skill cursor of a completed native execution", async () => {
		const plan = await admitNative("skill");
		const { store, decision } = await claim(plan.outbox.id);
		const replacement = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		try {
			if (decision.outcome !== "claimed")
				throw new Error("Expected native claim");
			const original = decision.claim;
			const sourceCommit = "1".repeat(40);
			await client`insert into platform.conversation_audit_events
				(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
				values ('fixture-skill-sandbox', ${original.conversationId}, null, ${original.agentId}, ${original.actorId},
					'conversation.sandbox.allocated', 'trace', 'request', now(),
					${client.json({ paseoStdioCandidate: { provider: "pi", sourceCommit, sha256: "2".repeat(64), validUntil: Date.now() + 60_000 } })})`;
			expect(
				await store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await store.recordRuntimeResponse({
					claim: original,
					hostSessionRef: "native-host",
					originalOperationAccepted: true,
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
				}),
			).toBe(true);
			const skill = original.nativeCapability;
			if (!skill) throw new Error("Expected original Skill");
			const evidence = {
				schemaVersion: 3 as const,
				type: "skill.evidence" as const,
				executionId: original.executionId,
				adapterEventKey: "fixture-bytes-key",
				cursor: "fixture-bytes-cursor",
				occurredAt: new Date().toISOString(),
				payload: {
					fact: "bytes_verified" as const,
					provider: "pi" as const,
					sourceCommit,
					packageDigest: "3".repeat(64),
					manifestDigest: "4".repeat(64),
					version: skill.capabilitySourceVersion,
					capabilityId: skill.capabilityId,
					directoryRevision: skill.directoryRevision,
					parametersDigest: skill.parametersDigest,
					operationRef: "fixture-operation",
					attemptRef: "fixture-attempt",
				},
			};
			expect(
				await transaction.persistSkillEvidence({
					agentId: original.agentId,
					actorId: original.actorId,
					authorizationRevision: original.authorizationRevision,
					hostSessionRef: "native-host",
					event: evidence,
					conversationId: original.conversationId,
					sessionGeneration: original.sessionGeneration,
					executionDeliveryFence: original.executionDeliveryFence,
					previousCursor: null,
					dispatchLease: {
						schemaVersion: 1,
						itemId: original.itemId,
						leaseOwner: original.leaseOwner,
						deliveryFence: original.deliveryFence,
					},
				}),
			).toBe("persisted");
			await client`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${original.itemId}`;
			const received: string[] = [];
			const dispatched = vi.fn();
			const runtimeHost: ConversationRuntimeHostPortV1 = {
				dispatch: dispatched,
				recoverStatus: vi.fn(),
				async recoverOriginalStatus() {
					return {
						schemaVersion: 2,
						executionId: original.executionId,
						hostSessionRef: "native-host",
						outcome: "found",
						status: "completed",
					};
				},
				async acknowledge(request) {
					received.push(`ack:${request.confirmedCursor}`);
				},
				async *events(request) {
					received.push(`read:${request.afterCursor}`);
					yield {
						...evidence,
						adapterEventKey: "fixture-acceptance-key",
						cursor: "fixture-native-cursor",
						payload: { ...evidence.payload, fact: "native_accepted" as const },
					};
					yield {
						schemaVersion: 1,
						type: "completed",
						executionId: original.executionId,
						adapterEventKey: "fixture-completed-key",
						cursor: "fixture-completed-cursor",
						occurredAt: evidence.occurredAt,
						payload: { status: "completed" },
					};
				},
			};
			const useCase = createConversationDispatchUseCaseV1({
				store: replacement,
				authorization: isolationAuthorization,
				runtimeHost,
				events: {
					...createConversationEventUseCaseV1({ transaction }),
					persistSkillEvidence: (write) =>
						transaction.persistSkillEvidence(write),
				},
			});
			const retry = {
				schemaVersion: 1 as const,
				itemId: original.itemId,
				workerId: "replacement-worker",
			};
			await client`update platform.conversation_executions set last_runtime_cursor = 'uncommitted-cursor' where execution_id = ${original.executionId}`;
			expect(await useCase.dispatch(retry)).toMatchObject({ outcome: "stale" });
			expect(received).toEqual([]);
			await client`update platform.conversation_executions set last_runtime_cursor = ${evidence.cursor} where execution_id = ${original.executionId}`;
			expect(await useCase.dispatch(retry)).toMatchObject({
				outcome: "accepted",
			});
			expect(received).toEqual([
				"ack:fixture-bytes-cursor",
				"read:fixture-bytes-cursor",
				"ack:fixture-native-cursor",
				"ack:fixture-completed-cursor",
			]);
			expect(dispatched).not.toHaveBeenCalled();
			expect(
				await dispatchState({
					itemId: original.itemId,
					executionId: original.executionId,
				}),
			).toMatchObject({ status: "succeeded", execution_status: "completed" });
		} finally {
			await Promise.all([
				transaction.close(),
				store.close(),
				replacement.close(),
			]);
		}
	});

	it("rejects tampered or ambiguous native origins and foreign leases", async () => {
		const plan = await admitNative("skill");
		const { store, decision } = await claim(plan.outbox.id);
		try {
			if (decision.outcome !== "claimed")
				throw new Error("Expected native claim");
			const owned = decision.claim;
			expect(
				await store.readRuntimeState({
					claim: { ...owned, leaseOwner: "foreign-worker" },
				}),
			).toBeNull();
			for (const [field, value] of Object.entries({
				capabilityId: "c".repeat(64),
				directoryRevision: "c".repeat(64),
				capabilitySourceVersion: "2.0.0",
				parametersDigest: "c".repeat(64),
				actorId: "foreign-user",
				sessionGeneration: 2,
			})) {
				await client`update platform.outbox_items set payload = ${client.json({ ...plan.outbox.payload, [field]: value })} where id = ${owned.itemId}`;
				expect(
					await store.readRuntimeState({ claim: owned }),
					field,
				).toBeNull();
			}
			await client`update platform.outbox_items set payload = ${client.json(plan.outbox.payload)} where id = ${owned.itemId}`;
			await expect(
				store.prepareRuntimeDispatch({ claim: owned, leaseDurationMs: 30_000 }),
			).resolves.toBe(true);
			const changedCapabilityId = "c".repeat(64);
			await client`update platform.outbox_items set payload = ${client.json({ ...plan.outbox.payload, capabilityId: changedCapabilityId })} where id = ${owned.itemId}`;
			if (!owned.nativeCapability) throw new Error("Expected native binding");
			expect(
				await store.readRuntimeState({
					claim: {
						...owned,
						nativeCapability: {
							...owned.nativeCapability,
							capabilityId: changedCapabilityId,
						},
					},
				}),
			).toBeNull();
			await client`update platform.outbox_items set payload = ${client.json(plan.outbox.payload)} where id = ${owned.itemId}`;
			await client`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id)
				values (${`conversation:turn:${owned.executionId}`}, 'conversation', ${owned.conversationId}, 'conversation.turn.submit.v1', '{}'::jsonb, 'ambiguous', 'ambiguous')`;
			expect(await store.readRuntimeState({ claim: owned })).toBeNull();
		} finally {
			await store.close();
		}
	});

	it("claims unknown Turn recovery after Agent stop without a ready Sandbox", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "unknown",
			hostSessionRef: "historical-host",
		});
		await client`update platform.agent_applications
			set status = 'stopped', desired_state = 'stopped',
				service_availability = null
			where agent_id = 'agent-dispatch'`;
		await client`update platform.session_sandbox_allocations
			set status = 'unknown', desired_state = 'stopped'
			where conversation_id = ${work.conversationId}`;
		const { decision, store } = await claim(
			work.itemId,
			"historical-recovery-worker",
		);
		try {
			expect(decision.outcome).toBe("claimed");
			if (decision.outcome === "claimed") {
				expect(decision.claim.executionStatus).toBe("unknown");
				expect(decision.claim.stopPending).toBe(false);
			}
		} finally {
			await store.close();
		}
	});

	it("wakes a still-starting Session Sandbox without the fixed retry delay", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const [workload] =
			await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		if (!workload) throw new Error("Expected verified Workload fixture");
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
		await client`update platform.session_sandbox_allocations
			set resource_policy = jsonb_set(resource_policy, '{namespace}', to_jsonb(${workloadTestPolicy.namespace}::text))
			where conversation_id = ${work.conversationId}`;
		await client`update platform.session_sandbox_allocations
			set resource_observation = jsonb_set(resource_observation, '{resources}',
				coalesce((select jsonb_agg(jsonb_set(resource, '{namespace}', to_jsonb(${workloadTestPolicy.namespace}::text)))
					from jsonb_array_elements(resource_observation->'resources') as resource), '[]'::jsonb))
			where conversation_id = ${work.conversationId}`;
		const itemId = `conversation:sandbox:${work.conversationId}:1`;
		await client`insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 status, available_at, created_at, updated_at)
			values (${itemId}, 'conversation', ${work.conversationId},
			 'conversation.sandbox.reconcile.v1', ${client.json({
					schemaVersion: 1,
					conversationId: work.conversationId,
					sessionGeneration: 1,
					deployment: workload.state.verified.deployment,
					modelProjection: null,
				})}, 'trace-sandbox-wakeup', 'request-sandbox-wakeup',
			 'pending', now(), now(), now())`;
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: {
				namespace: workloadTestPolicy.namespace,
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(workloadTestPolicy),
			},
			userDirectory: {
				async resolveUser(userId) {
					return {
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: [],
						authorizationRevision: "sandbox-wakeup",
					};
				},
			},
		});
		try {
			const claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "sandbox-wakeup-worker",
				leaseDurationMs: 30_000,
			});
			if (!claim) throw new Error("Expected Sandbox claim");
			const resources = claim.previousObservation?.resources ?? [];
			expect(resources).toHaveLength(6);
			expect(
				await store.recordSandboxObservation({
					claim,
					observation: { status: "observed", resources },
				}),
			).toBe("committed");
			const [retry] = await client<{ status: string; delay_ms: number }[]>`
				select status,
					extract(epoch from (available_at - clock_timestamp())) * 1000 as delay_ms
				from platform.outbox_items where id = ${itemId}`;
			expect(retry?.status).toBe("retry_scheduled");
			// The receiver performs a bounded in-lease wait first; an unready Pod
			// that remains unready returns to the paced retry and must not hot-loop.
			expect(Number(retry?.delay_ms)).toBeGreaterThan(750);
			expect(Number(retry?.delay_ms)).toBeLessThan(1_500);
		} finally {
			await store.close();
		}
	});

	it("reopens a completed Sandbox reconcile after a live runtime-unavailable failure", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "submitted",
		});
		const [sandbox] = await client<{ sandbox_id: string }[]>`
			select sandbox_id from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`;
		if (!sandbox) throw new Error("Expected Sandbox fixture");
		const itemId = `conversation:sandbox:${work.conversationId}:1`;
		await client`
			insert into platform.outbox_items
				(id, scope_type, scope_id, operation, payload, trace_id, request_id,
				 status, available_at, created_at, updated_at)
			values (${`conversation:sandbox:${work.conversationId}:0`}, 'conversation', ${work.conversationId},
				'conversation.sandbox.reconcile.v1', ${client.json({
					schemaVersion: 1,
					conversationId: work.conversationId,
					sessionGeneration: 99,
				})}, 'trace-history', 'request-history',
				'succeeded', 'infinity', now(), now())`;
		await client`
			insert into platform.outbox_items
				(id, scope_type, scope_id, operation, payload, trace_id, request_id,
				 status, available_at, created_at, updated_at)
			values (${itemId}, 'conversation', ${work.conversationId},
				'conversation.sandbox.reconcile.v1', ${client.json({
					schemaVersion: 1,
					conversationId: work.conversationId,
					sessionGeneration: 1,
				})}, 'trace-reopen', 'request-reopen',
				'succeeded', 'infinity', now(), now())`;
		const opened = await claim(work.itemId, "runtime-unavailable-worker");
		try {
			if (opened.decision.outcome !== "claimed")
				throw new Error("Expected Turn claim");
			expect(
				await opened.store.requestSandboxReconciliation({
					claim: opened.decision.claim,
				}),
			).toBe(true);
			const [row] = await client<{ status: string; available: boolean }[]>`
				select status, available_at <= clock_timestamp() as available
				from platform.outbox_items where id = ${itemId}`;
			expect(row).toEqual({ status: "pending", available: true });
			const [historical] = await client<{ status: string }[]>`
				select status from platform.outbox_items
				where id = ${`conversation:sandbox:${work.conversationId}:0`}`;
			expect(historical?.status).toBe("succeeded");
		} finally {
			await opened.store.close();
		}
	});

	/** 一个待认领的 Sandbox 准备意图（沿用上面“唤醒仍在启动的 Sandbox”用例的装配）。 */
	async function seedSandboxPrepareIntent(label: string) {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const [workload] =
			await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		if (!workload) throw new Error("Expected verified Workload fixture");
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
		await client`update platform.session_sandbox_allocations
			set resource_policy = jsonb_set(resource_policy, '{namespace}', to_jsonb(${workloadTestPolicy.namespace}::text))
			where conversation_id = ${work.conversationId}`;
		await client`update platform.session_sandbox_allocations
			set resource_observation = jsonb_set(resource_observation, '{resources}',
				coalesce((select jsonb_agg(jsonb_set(resource, '{namespace}', to_jsonb(${workloadTestPolicy.namespace}::text)))
					from jsonb_array_elements(resource_observation->'resources') as resource), '[]'::jsonb))
			where conversation_id = ${work.conversationId}`;
		const itemId = `conversation:sandbox:${work.conversationId}:1`;
		await client`insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 status, available_at, created_at, updated_at)
			values (${itemId}, 'conversation', ${work.conversationId},
			 'conversation.sandbox.reconcile.v1', ${client.json({
					schemaVersion: 1,
					conversationId: work.conversationId,
					sessionGeneration: 1,
					deployment: workload.state.verified.deployment,
					modelProjection: null,
				})}, ${`trace-${label}`}, ${`request-${label}`},
			 'pending', now(), now(), now())`;
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: {
				namespace: workloadTestPolicy.namespace,
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(workloadTestPolicy),
			},
			userDirectory: {
				async resolveUser(userId) {
					return {
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: [],
						authorizationRevision: label,
					};
				},
			},
		});
		return { work, itemId, store };
	}

	it("waits for bounded Skill delivery before preparing a new Session while resuming a frozen PVC claim", async () => {
		const { itemId, work, store } =
			await seedSandboxPrepareIntent("skill-delivery");
		const skill = workloadSkillFixtureV1("agent-dispatch", 4);
		try {
			const [row] =
				await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
			const legacy = {
				...row?.state.verified.deployment,
				...skill,
			};
			await client`update platform.workload_reconciliations set state=jsonb_set(state,'{verified,deployment}',${client.json(legacy)}) where agent_id='agent-dispatch'`;
			await client`update platform.outbox_items set payload=payload-'deployment'-'modelProjection' where id=${itemId}`;
			await client`update platform.session_sandbox_allocations set resource_policy=null, resource_observation=null, status='allocated' where conversation_id=${work.conversationId}`;
			const request = {
				schemaVersion: 1 as const,
				itemId,
				workerId: "skill-delivery",
				leaseDurationMs: 30_000,
			};
			await expect(
				store.claimSandboxReconciliation(request),
			).resolves.toBeNull();
			await client`update platform.outbox_items set available_at=now(), payload=payload || jsonb_build_object('deployment', ${client.json(legacy)}::jsonb) where id=${itemId}`;
			await expect(
				store.claimSandboxReconciliation(request),
			).resolves.toMatchObject({
				deployment: skill,
			});
		} finally {
			await store.close();
		}
	});

	it("freezes a versioned executor instance before Pod creation and rejects another UID under its original attempt", async () => {
		const { itemId, work, store } = await seedSandboxPrepareIntent(
			"executor-instance-v2",
		);
		try {
			await client`update platform.session_sandbox_allocations set status='observed',
				resource_observation=jsonb_build_object('status','observed','resources',coalesce((select jsonb_agg(r) from jsonb_array_elements(resource_observation->'resources') r where r->>'kind'='PersistentVolumeClaim'),'[]'::jsonb)) where conversation_id=${work.conversationId}`;
			const claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "instance-worker",
				leaseDurationMs: 30000,
			});
			if (!claim) throw new Error("missing fixture claim");
			const input = {
				kind: "prepare" as const,
				bindingDigest: "a".repeat(64),
				configurationVersion: "configuration-one",
				timeoutMs: 120000,
				approval: {
					schemaVersion: 2 as const,
					imageDigest: `registry.example/runtime@${claim.policy.imageDigest}`,
					verificationRef: "fixture-verified-consumer",
				},
			};
			const first = await store.transitionSandboxExecutorInstance({
				claim,
				mutation: input,
			});
			expect(first?.state.phase).toBe("prepared");
			expect(first?.state.startupRef).not.toBe(
				`${claim.sandbox.resourceName}-executor-${claim.resourceFence}`,
			);
			if (!first) throw new Error("missing prepared fact");
			const retried = await store.transitionSandboxExecutorInstance({
				claim,
				mutation: { ...input, timeoutMs: 900000 },
			});
			expect(retried?.state).toEqual(first.state);
			const permission = await store.transitionSandboxExecutorInstance({
				claim,
				mutation: {
					kind: "pod-create",
					attemptId: first.state.attemptId,
					revision: first.state.revision,
				},
			});
			expect(permission?.permit).toBe(true);
			if (!permission) throw new Error("missing creation permission");
			expect(
				(
					await store.transitionSandboxExecutorInstance({
						claim,
						mutation: {
							kind: "pod-create",
							attemptId: first.state.attemptId,
							revision: first.state.revision,
						},
					})
				)?.permit,
			).toBe(false);
			const resources = [
				{
					kind: "Pod" as const,
					namespace: claim.policy.namespace,
					name: claim.sandbox.resourceName,
					uid: "pod-original",
					resourceVersion: "1",
				},
				{
					kind: "Service" as const,
					namespace: claim.policy.namespace,
					name: claim.sandbox.resourceName,
					uid: "service-original",
					resourceVersion: "2",
				},
			];
			const bound = await store.transitionSandboxExecutorInstance({
				claim,
				mutation: {
					kind: "bind",
					attemptId: first.state.attemptId,
					revision: permission.state.revision,
					podUid: "pod-original",
					resources,
				},
			});
			expect(bound?.state.podUid).toBe("pod-original");
			if (!bound) throw new Error("missing bound fact");
			expect(
				await store.transitionSandboxExecutorInstance({
					claim,
					mutation: {
						kind: "bind",
						attemptId: first.state.attemptId,
						revision: bound.state.revision,
						podUid: "pod-replacement",
						resources: resources.map((r) =>
							r.kind === "Pod" ? { ...r, uid: "pod-replacement" } : r,
						),
					},
				}),
			).toBeNull();
			expect(
				(
					await store.transitionSandboxExecutorInstance({
						claim,
						mutation: { kind: "read" },
					})
				)?.state.podUid,
			).toBe("pod-original");
		} finally {
			await store.close();
		}
	});

	it("adopts only the persisted Host key and original scope, and holds unknown publication or retirement without releasing the instance", async () => {
		const { itemId, work, store } = await seedSandboxPrepareIntent(
			"executor-verified-adoption",
		);
		try {
			await client`update platform.session_sandbox_allocations set status='observed',resource_observation=jsonb_build_object('status','observed','resources',coalesce((select jsonb_agg(r) from jsonb_array_elements(resource_observation->'resources') r where r->>'kind'='PersistentVolumeClaim'),'[]'::jsonb)) where conversation_id=${work.conversationId}`;
			let claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "adoption-worker",
				leaseDurationMs: 30000,
			});
			if (!claim) throw new Error("missing claim");
			const command = async (mutation: ExecutorInstanceMutationV2) => {
				if (!claim) throw new Error("missing claim");
				const result = await store.transitionSandboxExecutorInstance({
					claim,
					mutation,
				});
				if (result) claim = result.claim as typeof claim;
				return result?.state ?? null;
			};
			const prepared = await command({
				kind: "prepare",
				bindingDigest: "a".repeat(64),
				configurationVersion: "configuration-one",
				timeoutMs: 120000,
				approval: {
					schemaVersion: 2,
					imageDigest: `registry.example/runtime@${claim.policy.imageDigest}`,
					verificationRef: "verified-4",
				},
			});
			if (!prepared) throw new Error("missing prepared");
			let state = await command({
				kind: "pod-create",
				attemptId: prepared.attemptId,
				revision: prepared.revision,
			});
			if (!state) throw new Error("missing pending");
			const resources = [
				{
					kind: "Pod" as const,
					namespace: claim.policy.namespace,
					name: claim.sandbox.resourceName,
					uid: "original-pod",
					resourceVersion: "1",
				},
				{
					kind: "Service" as const,
					namespace: claim.policy.namespace,
					name: claim.sandbox.resourceName,
					uid: "original-service",
					resourceVersion: "2",
				},
			];
			state = await command({
				kind: "bind",
				attemptId: state.attemptId,
				revision: state.revision,
				podUid: "original-pod",
				resources,
			});
			if (!state) throw new Error("missing bound");
			const issuer = generateKeyPairSync("ed25519");
			const material = issueExecutorStartIdentityV1(
				executorInstanceStartV2(state),
				issuer.privateKey,
			);
			state = await command({
				kind: "delivery",
				attemptId: state.attemptId,
				revision: state.revision,
				hostPublicKey: material.host.statement.publicKey,
				runnerPublicKey: material.runner.statement.publicKey,
				identityDigest: "c".repeat(64),
			});
			if (!state?.delivery) throw new Error("missing delivery");
			const pending = structuredClone(state);
			expect(
				await command({
					kind: "delivery",
					attemptId: state.attemptId,
					revision: state.revision,
					hostPublicKey: "other",
					runnerPublicKey: "other-key",
					identityDigest: "d".repeat(64),
				}),
			).toBeNull();
			expect((await command({ kind: "read" }))?.delivery).toEqual(
				pending.delivery,
			);
			state = await command({
				kind: "published",
				attemptId: state.attemptId,
				revision: state.revision,
				projection: {
					kind: "Secret",
					namespace: claim.policy.namespace,
					name: state.startupRef,
					uid: "original-projection",
					resourceVersion: "3",
				},
			});
			if (!state?.delivery || !state.podUid || !state.recordRef)
				throw new Error("missing projection");
			const originalState = state;
			const unsigned = {
				schemaVersion: 2 as const,
				purpose: "executor-instance-adoption-v2" as const,
				challenge: state.delivery.challenge,
				startupRef: state.startupRef,
				attemptId: state.attemptId,
				recordRef: state.recordRef,
				podUid: state.podUid,
				bindingDigest: state.bindingDigest,
				factDigest: createHash("sha256")
					.update(executorInstanceFactBytesV2(executorInstanceStartV2(state)))
					.digest("hex"),
				generation: state.generation,
				resourceFence: state.resourceFence,
				epoch: randomUUID(),
				pinDigest: "e".repeat(64),
			};
			const key = createPrivateKey({
				key: Buffer.from(material.host.privateKey, "base64url"),
				format: "der",
				type: "pkcs8",
			});
			const signed = (value: typeof unsigned) => ({
				...value,
				signature: sign(
					null,
					Buffer.from(executorInstanceAdoptionBytesV2(value)),
					key,
				).toString("base64url"),
			});
			const impostor = generateKeyPairSync("ed25519");
			expect(
				await command({
					kind: "adopted",
					attemptId: state.attemptId,
					revision: state.revision,
					proof: {
						...unsigned,
						signature: sign(
							null,
							Buffer.from(executorInstanceAdoptionBytesV2(unsigned)),
							impostor.privateKey,
						).toString("base64url"),
					},
				}),
			).toBeNull();
			for (const wrong of [
				{ ...unsigned, podUid: "another-pod" },
				{ ...unsigned, resourceFence: unsigned.resourceFence + 1 },
				{ ...unsigned, challenge: randomUUID() },
			])
				expect(
					await command({
						kind: "adopted",
						attemptId: state.attemptId,
						revision: state.revision,
						proof: signed(wrong),
					}),
				).toBeNull();
			state = await command({
				kind: "adopted",
				attemptId: state.attemptId,
				revision: state.revision,
				proof: signed(unsigned),
			});
			if (!state) throw new Error("missing adoption");
			expect(state.adoption?.epoch).toBe(unsigned.epoch);
			for (const badClaim of [
				{ ...claim, deliveryFence: claim.deliveryFence + 1 },
				{ ...claim, sandbox: { ...claim.sandbox, agentId: "foreign-agent" } },
				{
					...claim,
					sandbox: {
						...claim.sandbox,
						principal: { kind: "user" as const, id: "foreign-owner" },
					},
				},
			])
				expect(
					await store.transitionSandboxExecutorInstance({
						claim: badClaim,
						mutation: { kind: "read" },
					}),
				).toBeNull();
			state = await command({
				kind: "cleanup-request",
				attemptId: state.attemptId,
				revision: state.revision,
			});
			if (!state) throw new Error("missing cleanup");
			state = await command({
				kind: "cleanup-absent",
				attemptId: state.attemptId,
				revision: state.revision,
			});
			if (!state) throw new Error("missing absence");
			state = await command({
				kind: "seal",
				attemptId: state.attemptId,
				revision: state.revision,
			});
			if (!state) throw new Error("missing seal");
			expect(
				await command({
					kind: "retired",
					attemptId: state.attemptId,
					revision: state.revision,
				}),
			).toBeNull();
			for (const resource of resources) {
				const progress = {
					resource,
					deleteAttemptId: randomUUID(),
					state: "delete-requested" as const,
					callResult: "unknown" as const,
				};
				state = await command({
					kind: "retirement-progress",
					attemptId: state.attemptId,
					revision: state.revision,
					progress,
				});
				if (!state) throw new Error("missing removal");
				state = await command({
					kind: "retirement-progress",
					attemptId: state.attemptId,
					revision: state.revision,
					progress: { ...progress, state: "absent" },
				});
				if (!state) throw new Error("missing absence");
			}
			state = await command({
				kind: "retired",
				attemptId: state.attemptId,
				revision: state.revision,
			});
			expect(state?.phase).toBe("retired");
			const replacement = await command({
				kind: "prepare",
				bindingDigest: originalState.bindingDigest,
				configurationVersion: originalState.configurationVersion,
				timeoutMs: 120000,
				approval: originalState.approval,
			});
			expect(replacement?.startupRef).not.toBe(originalState.startupRef);
			expect(replacement?.expiresAt).toBeGreaterThan(originalState.expiresAt);
			const [rows] = await client<
				{ states: number }[]
			>`select count(*)::int as states from platform.conversation_audit_events where conversation_id=${work.conversationId} and details->>'checkpoint'='executor-instance-v2'`;
			expect(rows?.states).toBeGreaterThan(10);
		} finally {
			await store.close();
		}
	});

	it("freezes the executor projection deadline across expired and replacement Worker leases", async () => {
		const { itemId, work, store } =
			await seedSandboxPrepareIntent("executor-startup");
		try {
			const claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "original-worker",
				leaseDurationMs: 30_000,
			});
			if (!claim) throw new Error("Expected original startup claim");
			const startupRef = `${claim.sandbox.resourceName}-executor-${claim.resourceFence}`;
			const input = { claim, startupRef, timeoutMs: 120_000 };
			const deadline = await store.recordSandboxExecutorStartup(input);
			expect(deadline).toBeGreaterThan(Date.now());
			await expect(
				store.recordSandboxExecutorStartup({ ...input, startupRef: "other" }),
			).rejects.toThrow();
			await client`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${itemId}`;
			expect(await store.recordSandboxExecutorStartup(input)).toBeNull();
			const replacement = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "replacement-worker",
				leaseDurationMs: 30_000,
			});
			if (!replacement) throw new Error("Expected replacement claim");
			expect(
				await store.recordSandboxExecutorStartup({
					claim: replacement,
					startupRef,
					timeoutMs: 900_000,
				}),
			).toBe(deadline);
			const rows = await client`
				select details from platform.conversation_audit_events
				where conversation_id = ${work.conversationId}
					and action = 'conversation.sandbox.observed'
					and details->>'checkpoint' = 'executor-startup'
			`;
			expect(rows).toHaveLength(1);
			expect(rows[0]?.details).toMatchObject({
				startupRef,
				deadlineMs: deadline,
			});
		} finally {
			await store.close();
		}
	});

	it("rejects ready after a replacement lease takes over expired executor retirement", async () => {
		const { itemId, work, store } = await seedSandboxPrepareIntent(
			"executor-late-ready",
		);
		try {
			await client`update platform.session_sandbox_allocations
				set status='observed', resource_observation=resource_observation || '{"status":"observed"}'::jsonb
				where conversation_id=${work.conversationId}`;
			const claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "original-retirement-worker",
				leaseDurationMs: 30_000,
			});
			if (!claim?.previousObservation)
				throw new Error("Expected original resources");
			await store.recordSandboxExecutorStartup({
				claim,
				startupRef: `${claim.sandbox.resourceName}-executor-${claim.resourceFence}`,
				timeoutMs: 1_000,
			});
			await client`update platform.conversation_audit_events
				set details=details || '{"deadlineMs":1}'::jsonb
				where conversation_id=${work.conversationId} and details->>'checkpoint'='executor-startup'`;
			const resources = claim.previousObservation.resources;
			const lateReady = {
				status: "ready" as const,
				executorDrainRequired: true as const,
				resources,
			};
			expect(
				await store.recordSandboxObservation({ claim, observation: lateReady }),
			).toBe("stale");
			const originals = resources.filter(
				({ kind }) => kind === "Pod" || kind === "Service",
			);
			expect(
				await store.recordSandboxExecutorRetirement({
					claim,
					resources: originals,
				}),
			).toEqual(originals);
			await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id=${itemId}`;
			const replacement = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "replacement-retirement-worker",
				leaseDurationMs: 30_000,
			});
			if (!replacement) throw new Error("Expected replacement lease");
			expect(
				await store.recordSandboxExecutorRetirement({
					claim: replacement,
					resources: [],
				}),
			).toEqual(originals);
			expect(
				await store.recordSandboxObservation({
					claim: replacement,
					observation: lateReady,
				}),
			).toBe("stale");
			const [allocation] =
				await client`select status from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`;
			expect(allocation?.status).toBe("applying");
		} finally {
			await store.close();
		}
	});

	it.each([false, true])(
		"closes only never-admitted expired executor preparation (prior readiness %s)",
		async (wasReady) => {
			const { itemId, work, store } = await seedSandboxPrepareIntent(
				"executor-retirement",
			);
			try {
				await client`update platform.session_sandbox_allocations
				set status = 'observed', resource_observation = resource_observation || '{"status":"observed"}'::jsonb
				where conversation_id = ${work.conversationId}`;
				const claim = await store.claimSandboxReconciliation({
					schemaVersion: 1,
					itemId,
					workerId: "executor-operator",
					leaseDurationMs: 30_000,
				});
				if (!claim) throw new Error("Expected original startup claim");
				const startupRef = `${claim.sandbox.resourceName}-executor-${claim.resourceFence}`;
				await store.recordSandboxExecutorStartup({
					claim,
					startupRef,
					timeoutMs: 1_000,
				});
				await client`update platform.conversation_audit_events
				set details = details || '{"deadlineMs":1}'::jsonb
				where conversation_id = ${work.conversationId} and details->>'checkpoint' = 'executor-startup'`;
				const resources = (claim.previousObservation?.resources ?? []).filter(
					({ kind }) => kind === "Service" || kind === "Pod",
				);
				if (wasReady) {
					await client`insert into platform.conversation_audit_events
					(id, conversation_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
					values ('prior-ready', ${work.conversationId}, ${claim.sandbox.agentId}, ${claim.sandbox.principal.id},
						'conversation.sandbox.observed', 'trace', 'request', now(), ${client.json(
							{
								status: "ready",
								executorDrainRequired: true,
								sandboxId: claim.sandbox.sandboxId,
								sessionGeneration: claim.sandbox.generation,
								resourceFence: claim.resourceFence,
							},
						)})`;
					expect(
						await store.recordSandboxExecutorRetirement({ claim, resources }),
					).toBeNull();
					return;
				}

				expect(
					await store.recordSandboxExecutorRetirement({ claim, resources }),
				).toEqual(resources);
				const pod = resources.find((resource) => resource.kind === "Pod");
				if (!pod) throw new Error("Missing original Pod");
				expect(
					await store.recordSandboxExecutorRetirement({
						claim,
						resources: [{ ...pod, uid: "replacement" }],
					}),
				).toBeNull();
				expect(
					await store.recordSandboxExecutorRetirement({ claim, resources: [] }),
				).toEqual(resources);
				await store.recordSandboxObservation({
					claim,
					observation: {
						status: "unknown",
						failureCode: "runtime.executor_identity_timeout",
						resources: (claim.previousObservation?.resources ?? []).filter(
							({ kind }) => kind !== "Service" && kind !== "Pod",
						),
					},
				});
				const [outbox] =
					await client`select status from platform.outbox_items where id = ${itemId}`;
				expect(outbox?.status).toBe("failed");
				const [allocation] =
					await client`select status, resource_observation from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`;
				expect(allocation).toMatchObject({
					status: "unknown",
					resource_observation: {
						failureCode: "runtime.executor_identity_timeout",
						resources: expect.arrayContaining([
							expect.objectContaining({ kind: "PersistentVolumeClaim" }),
						]),
					},
				});
				expect(
					await store.claimSandboxReconciliation({
						schemaVersion: 1,
						itemId,
						workerId: "executor-retry",
						leaseDurationMs: 30_000,
					}),
				).toBeNull();
			} finally {
				await store.close();
			}
		},
	);

	it("uses the normal prepare window only for current healthy startup evidence (#3739)", async () => {
		const { itemId, store, work } =
			await seedSandboxPrepareIntent("normal-window");
		const delays: number[] = [];
		let sandboxId = "";
		try {
			for (let index = 0; index < 7; index += 1) {
				if (index > 0)
					await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
				const claim = await store.claimSandboxReconciliation({
					schemaVersion: 1,
					itemId,
					workerId: "normal-window-worker",
					leaseDurationMs: 30_000,
				});
				if (!claim) throw new Error("Expected Sandbox claim");
				sandboxId = claim.sandbox.sandboxId;
				const resources = claim.previousObservation?.resources ?? [];
				expect(resources).toHaveLength(6);
				expect(
					await store.recordSandboxObservation({
						claim,
						observation: {
							status: "observed",
							waitingReason: "ContainerCreating",
							resources,
						},
					}),
				).toBe("committed");
				const [row] = await client<{ delayMs: number }[]>`
					select extract(epoch from (available_at - clock_timestamp())) * 1000 as "delayMs"
					from platform.outbox_items where id = ${itemId}`;
				delays.push(Number(row?.delayMs));
			}
			expect(delays[6]).toBeLessThanOrEqual(1_000);

			// Unknown evidence closes the window and returns to exponential pacing.
			for (let index = 0; index < 7; index += 1) {
				await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
				const claim = await store.claimSandboxReconciliation({
					schemaVersion: 1,
					itemId,
					workerId: "normal-window-unknown-worker",
					leaseDurationMs: 30_000,
				});
				if (!claim) throw new Error("Expected unknown claim");
				const resources = claim.previousObservation?.resources ?? [];
				expect(
					await store.recordSandboxObservation({
						claim,
						observation: { status: "unknown", resources },
					}),
				).toBe("unknown");
			}
			const [unknownDelay] = await client<{ delayMs: number }[]>`
				select extract(epoch from (available_at - clock_timestamp())) * 1000 as "delayMs" from platform.outbox_items where id = ${itemId}`;
			expect(Number(unknownDelay?.delayMs)).toBeGreaterThan(1_000);
			// A new valid observed event reopens a current normal window.
			await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
			const reopened = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "normal-window-reopen-worker",
				leaseDurationMs: 30_000,
			});
			if (!reopened) throw new Error("Expected reopen claim");
			const reopenedResources = reopened.previousObservation?.resources ?? [];
			expect(
				await store.recordSandboxObservation({
					claim: reopened,
					observation: {
						status: "observed",
						waitingReason: "PodInitializing",
						resources: reopenedResources,
					},
				}),
			).toBe("committed");
			const [reopenedDelay] = await client<{ delayMs: number }[]>`
				select extract(epoch from (available_at - clock_timestamp())) * 1000 as "delayMs" from platform.outbox_items where id = ${itemId}`;
			expect(Number(reopenedDelay?.delayMs)).toBeLessThanOrEqual(1_000);
			const [explain] =
				await client`explain (format json) select details->>'progress'
				from platform.conversation_audit_events
				where conversation_id = ${work.conversationId}
					and action = 'conversation.sandbox.observed'
					and details->>'sandboxId' = ${sandboxId}
					and details->>'sessionGeneration' = '1'
					and details->>'resourceFence' = '1'
				order by occurred_at desc, id desc limit 1`;
			const plan = JSON.stringify(explain?.["QUERY PLAN"] ?? explain);
			expect(plan).toMatch(/conversation_audit_conversation_idx|Index Scan/i);
		} finally {
			await store.close();
		}
	});

	it("keeps a starting Runtime on the normal pace and restarts the ladder after the window (#3922)", async () => {
		const { itemId, store, work } =
			await seedSandboxPrepareIntent("runtime-starting");
		const observe = async (startup: {
			readonly waitingReason?: "ContainerCreating";
			readonly runtimeStarting?: true;
			readonly failureCode?: "runtime.startup";
		}) => {
			await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
			const claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "runtime-starting-worker",
				leaseDurationMs: 30_000,
			});
			if (!claim) throw new Error("Expected Sandbox claim");
			const resources = claim.previousObservation?.resources ?? [];
			expect(resources).toHaveLength(6);
			expect(
				await store.recordSandboxObservation({
					claim,
					observation: { status: "observed", resources, ...startup },
				}),
			).toBe("committed");
			const [row] = await client<{ delayMs: number }[]>`
				select extract(epoch from (available_at - clock_timestamp())) * 1000 as "delayMs"
				from platform.outbox_items where id = ${itemId}`;
			return Number(row?.delayMs);
		};
		const ageAnchor = (seconds: number) =>
			client`update platform.conversation_audit_events
				set occurred_at = clock_timestamp() - ${seconds} * interval '1 second'
				where conversation_id = ${work.conversationId} and action = 'conversation.sandbox.observed'`;
		try {
			// ContainerCreating, then a started Runtime whose Host is not Ready yet.
			const startup: number[] = [];
			for (let index = 0; index < 6; index += 1)
				startup.push(await observe({ waitingReason: "ContainerCreating" }));
			for (let index = 0; index < 8; index += 1)
				startup.push(await observe({ runtimeStarting: true }));
			for (const delay of startup) expect(delay).toBeLessThanOrEqual(1_000);
			// Unchanged progress keeps one anchor audit for the whole startup.
			expect((await sandboxRetryState(itemId)).audits).toBe(1);
			// Outliving the 60 s window restarts the ladder instead of jumping to 60 s.
			await ageAnchor(61);
			expect(await observe({ runtimeStarting: true })).toBeLessThanOrEqual(
				1_000,
			);
			// A known failure keeps the stalled-attempt ladder, already at its cap.
			expect(await observe({ failureCode: "runtime.startup" })).toBeGreaterThan(
				30_000,
			);
			// Long after the window the restarted ladder reaches its cap again.
			await ageAnchor(200);
			expect(await observe({ runtimeStarting: true })).toBeGreaterThan(30_000);
			expect((await sandboxRetryState(itemId)).audits).toBe(1);
		} finally {
			await store.close();
		}
	});

	it.each(["workload", "configuration"] as const)(
		"defers waiting Sandbox claims before taking Agent locks across Worker restarts (%s, #3461)",
		async (waitingFor) => {
			const { work, itemId, store } =
				await seedSandboxPrepareIntent("workload-wait");
			const [ready] =
				await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
			if (waitingFor === "workload")
				await client`update platform.workload_reconciliations set state = jsonb_set(state, '{phase}', '"preflight"') where agent_id = 'agent-dispatch'`;
			else
				await client`update platform.agents set current_configuration_revision = 5 where id = 'agent-dispatch'`;
			const request = {
				schemaVersion: 1 as const,
				itemId,
				workerId: "waiting-worker",
				leaseDurationMs: 30_000,
			};
			let pending:
				| ReturnType<typeof store.claimSandboxReconciliation>
				| undefined;
			let restarted: PostgresConversationDispatchStoreV1 | undefined;
			try {
				// Reproduce the production lock conflict: a Sandbox claim holds Agent
				// FOR SHARE while waiting on its Conversation, so Workload skips it.
				await client.begin(async (blocker) => {
					const [owner] = await blocker`select pg_backend_pid() as pid`;
					await blocker`select id from platform.conversations where id = ${work.conversationId} for update`;
					pending = store.claimSandboxReconciliation(request);
					await expect
						.poll(
							async () =>
								(
									await client`select 1 from pg_stat_activity where ${owner?.pid} = any(pg_blocking_pids(pid))`
								).length,
							{ timeout: 2000, interval: 10 },
						)
						.toBeGreaterThan(0);
					expect(
						await client`select id from platform.agents where id = 'agent-dispatch' for update skip locked`,
					).toHaveLength(0);
				});
				expect(await pending).toBeNull();
				const [deferred] =
					await client`select available_at, delivery_fence, attempt_count, extract(epoch from (available_at - clock_timestamp())) as delay from platform.outbox_items where id = ${itemId}`;
				expect(Number(deferred?.delay)).toBeGreaterThan(0);
				expect(Number(deferred?.delay)).toBeLessThanOrEqual(1);
				expect(Number(deferred?.delivery_fence)).toBe(0);
				expect(deferred?.attempt_count).toBe(0);
				await store.close();
				restarted = new PostgresConversationDispatchStoreV1({
					databaseUrl,
					sandboxPolicy: {
						namespace: workloadTestPolicy.namespace,
						resourceConfigurationHash:
							workloadResourceConfigurationHashV1(workloadTestPolicy),
					},
					userDirectory: {
						async resolveUser(userId) {
							return {
								schemaVersion: 1,
								userId,
								accountStatus: "active",
								organizationIds: [],
								authorizationRevision: "workload-wait",
							};
						},
					},
				});
				const restartedStore = restarted;
				// Keep the deadline distant during the controlled lock test, even on a
				// slow CI host. A queued discovery result must not reacquire Agent locks.
				await client`update platform.outbox_items set available_at = clock_timestamp() + interval '1 minute' where id = ${itemId}`;
				expect(
					(await restarted.findDispatchable({ limit: 100 })).some(
						(item) => item.itemId === itemId,
					),
				).toBe(false);
				await client.begin(async (update) => {
					await update`select id from platform.agents where id = 'agent-dispatch' for update`;
					await expect(
						Promise.race([
							restartedStore.claimSandboxReconciliation(request),
							new Promise((resolve) =>
								setTimeout(() => resolve("blocked-on-agent"), 1000),
							),
						]),
					).resolves.toBeNull();
					await update`update platform.workload_reconciliations set state = ${update.json(ready?.state)} where agent_id = 'agent-dispatch'`;
					await update`update platform.agents set current_configuration_revision = 4 where id = 'agent-dispatch'`;
				});
				await client`update platform.outbox_items set available_at = clock_timestamp() where id = ${itemId}`;
				const claimed = await restarted.claimSandboxReconciliation(request);
				expect(claimed).toMatchObject({
					purpose: "prepare",
					deliveryFence: 1,
					attemptCount: 1,
					sandbox: { sessionId: work.conversationId },
				});
				const lease = () =>
					client`select status, available_at, lease_owner, lease_expires_at, delivery_fence, attempt_count from platform.outbox_items where id = ${itemId}`;
				const leased = await lease();
				await client`update platform.workload_reconciliations set state = jsonb_set(state, '{phase}', '"preflight"') where agent_id = 'agent-dispatch'`;
				expect(await restarted.claimSandboxReconciliation(request)).toBeNull();
				expect(await lease()).toEqual(leased);
			} finally {
				await pending?.catch(() => {});
				await Promise.allSettled([store.close(), restarted?.close()]);
			}
		},
	);

	it("paces an expired Sandbox lease without changing its delivery fence (#3461)", async () => {
		const { itemId, store } = await seedSandboxPrepareIntent(
			"expired-workload-wait",
		);
		const request = {
			schemaVersion: 1 as const,
			itemId,
			workerId: "expired-worker",
			leaseDurationMs: 30_000,
		};
		try {
			// Start with an eligible item so the first claim does not depend on the VM clock.
			await client`update platform.outbox_items set available_at = '2000-01-01T00:00:00Z' where id = ${itemId}`;
			const waitReasons: SessionSandboxClaimWaitReasonV1[] = [];
			const claim = await store.claimSandboxReconciliation(request, (reason) =>
				waitReasons.push(reason),
			);
			expect(waitReasons).toEqual([]);
			expect(claim).toMatchObject({ deliveryFence: 1, attemptCount: 1 });
			await client`update platform.workload_reconciliations set state = jsonb_set(state, '{phase}', '"preflight"') where agent_id = 'agent-dispatch'`;
			await client`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${itemId}`;
			expect(await store.claimSandboxReconciliation(request)).toBeNull();
			const [deferred] =
				await client`select status, lease_owner, lease_expires_at, delivery_fence::int as fence, attempt_count, available_at > clock_timestamp() as delayed from platform.outbox_items where id = ${itemId}`;
			expect(deferred).toEqual({
				status: "retry_scheduled",
				lease_owner: null,
				lease_expires_at: null,
				fence: 1,
				attempt_count: 1,
				delayed: true,
			});
			expect(
				(await store.findDispatchable({ limit: 100 })).some(
					(item) => item.itemId === itemId,
				),
			).toBe(false);
			if (!claim) throw new Error("Expected original lease");
			expect(
				await store.prepareSandboxReconciliation({
					claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(false);
		} finally {
			await store.close();
		}
	});

	/** 把共享夹具 Agent 改成 API 创建（无审批修订号）；返回恢复函数，供用例结束时还原。 */
	async function useApiCreatedAgent(agentId = "agent-dispatch") {
		await client`update platform.agent_applications
			set creation_channel = 'api', creator_principal_type = 'user',
				creator_principal_id = 'owner-a', approval_revision = null
			where agent_id = ${agentId}`;
		return async () => {
			await client`update platform.agent_applications
				set creation_channel = 'web', creator_principal_type = null,
					creator_principal_id = null, approval_revision = 1
				where agent_id = ${agentId}`;
		};
	}

	it("claims a Session Sandbox of an API-created Agent (#2775)", async () => {
		const { itemId, store } = await seedSandboxPrepareIntent(
			"sandbox-api-created",
		);
		const restore = await useApiCreatedAgent();
		try {
			const claim = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId,
				workerId: "sandbox-api-created-worker",
				leaseDurationMs: 30_000,
			});
			expect(claim).not.toBeNull();
		} finally {
			await restore();
			await store.close();
		}
	});

	it("revalidates a waiting Task of an API-created Agent without failing the dispatch (#2775)", async () => {
		const waiting = await seed("conversation.turn.submit.v1", {
			executionStatus: "waiting",
		});
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now()) on conflict do nothing`;
		// 等待中的任务夹具不带授权记录；按 Web 受理时的形状补一条，让复核走到管理状态读取。
		await client`insert into platform.task_authorization_records(id, execution_id, boundary)
			values (${`authorization-${waiting.executionId}`}, ${waiting.executionId}, ${client.json(
				{
					schemaVersion: 1,
					principal: { kind: "user", id: "actor-dispatch" },
					agentId: "agent-dispatch",
					channelId: "web",
					identityRevision: "identity-dispatch",
					agentAuthorizationRevision: "authorization-dispatch",
					// actor-dispatch 是 Owner：当前访问来源是 owner。
					accessSources: [{ kind: "owner", userId: "actor-dispatch" }],
				},
			)}) on conflict (execution_id) do nothing`;
		const restore = await useApiCreatedAgent();
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			userDirectory: {
				async resolveUser(userId) {
					return {
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: [],
						authorizationRevision: "identity-dispatch",
					};
				},
			},
		});
		try {
			const decision = await store.claim({
				schemaVersion: 1,
				itemId: waiting.itemId,
				workerId: "waiting-api-created-worker",
				leaseDurationMs: 30_000,
			});
			// 修复前，认领时的复核读到缺 creationChannel 的管理状态，claim 抛 ConversationDispatchStoreError；
			// 复核若判定撤权则返回 failed 并取消任务。两者都不应发生：要么认领，要么继续等待。
			expect(["claimed", "busy"]).toContain(decision.outcome);
			if (decision.outcome === "claimed")
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				});
			const [execution] = await client<{ status: string }[]>`
				select status from platform.conversation_executions
				where execution_id = ${waiting.executionId}`;
			expect(["cancelled", "failed"]).not.toContain(execution?.status);
			expect(
				await client`select 1 from platform.task_control_records
					where execution_id = ${waiting.executionId}`,
			).toHaveLength(0);
		} finally {
			await restore();
			await store.close();
		}
	});

	async function sandboxRetryState(itemId: string) {
		const [row] = await client<
			{
				status: string;
				attempt_count: number;
				delay_s: number;
				audits: number;
				payload_keys: string;
			}[]
		>`select o.status, o.attempt_count,
				round(extract(epoch from (o.available_at - clock_timestamp())))::int as delay_s,
				(select count(*)::int from platform.conversation_audit_events a
					where a.conversation_id = o.scope_id
						and a.action = 'conversation.sandbox.observed') as audits,
				(select string_agg(key, ',' order by key) from jsonb_object_keys(o.payload) as key) as payload_keys
			from platform.outbox_items o where o.id = ${itemId}`;
		if (!row) throw new Error(`Expected outbox item ${itemId}`);
		return row;
	}

	/** 让下一次 claim 不受退避延迟影响，直接认领条目并记录一次观测。 */
	async function recordSandboxAttempt(
		store: PostgresConversationDispatchStoreV1,
		itemId: string,
		observation:
			| { status: "unknown" }
			| { status: "observed"; sameResources: true },
	) {
		await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
		const claim = await store.claimSandboxReconciliation({
			schemaVersion: 1,
			itemId,
			workerId: "sandbox-backoff-worker",
			leaseDurationMs: 30_000,
		});
		if (!claim) throw new Error("Expected Sandbox claim");
		await store.recordSandboxObservation({
			claim,
			observation:
				observation.status === "unknown"
					? { status: "unknown", resources: [] }
					: {
							status: "observed",
							resources: claim.previousObservation?.resources ?? [],
						},
		});
	}

	it("paces an unknown Sandbox by consecutive retries up to 60 s without ending the item or auditing every attempt (#2456)", async () => {
		const { work, itemId, store } =
			await seedSandboxPrepareIntent("sandbox-backoff");
		try {
			const payloadKeys = (await sandboxRetryState(itemId)).payload_keys;
			const delays: number[] = [];
			for (let attempt = 1; attempt <= 13; attempt += 1) {
				await recordSandboxAttempt(store, itemId, { status: "unknown" });
				const state = await sandboxRetryState(itemId);
				// 条目始终保留为待重试，不会失败或被当作收敛；只有首次观测写审计。
				expect(state).toMatchObject({
					status: "retry_scheduled",
					attempt_count: attempt,
					audits: 1,
				});
				delays.push(state.delay_s);
			}
			// 前 5 次重复重试保持 1 s，第 6 次起 2/4/8/16/32 s 翻倍并封顶 60 s。
			expect(delays).toEqual([1, 1, 1, 1, 1, 1, 2, 4, 8, 16, 32, 60, 60]);
			const [audit] = await client<{ progress: string }[]>`
				select details->>'progress' as progress from platform.conversation_audit_events
				where conversation_id = ${work.conversationId} and action = 'conversation.sandbox.observed'`;
			expect(audit?.progress).toMatch(/^[0-9a-f]{32}$/);
			// payload 形状不变：旧版本 Worker 对它做严格比较，回滚后仍能认领。
			expect((await sandboxRetryState(itemId)).payload_keys).toBe(payloadKeys);
		} finally {
			await store.close();
		}
	});

	it("returns to the base delay and audits again when the Sandbox evidence changes (#2456)", async () => {
		const { itemId, store } = await seedSandboxPrepareIntent(
			"sandbox-backoff-change",
		);
		try {
			for (let attempt = 1; attempt <= 12; attempt += 1)
				await recordSandboxAttempt(store, itemId, { status: "unknown" });
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 60,
				audits: 1,
			});
			// 观测从 unknown 变为 observed：证据变化，立即回到 1 s 并再写一行审计。
			await recordSandboxAttempt(store, itemId, {
				status: "observed",
				sameResources: true,
			});
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 2,
			});
			// 相同的 observed 继续停滞：等待就绪不退避，也不再逐次写审计。
			await recordSandboxAttempt(store, itemId, {
				status: "observed",
				sameResources: true,
			});
			expect(await sandboxRetryState(itemId)).toMatchObject({
				status: "retry_scheduled",
				delay_s: 1,
				audits: 2,
			});
			// 又回到 unknown：证据再次变化，重复重试的计数从 1 重新开始。
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 3,
			});
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 3,
			});
		} finally {
			await store.close();
		}
	});

	it("treats an audit row written before the progress fingerprint existed as a change (#2456)", async () => {
		const { work, itemId, store } = await seedSandboxPrepareIntent(
			"sandbox-backoff-legacy",
		);
		try {
			const [binding] = await client<
				{ sandbox_id: string; session_generation: string }[]
			>`select sandbox_id, session_generation from platform.session_sandbox_allocations
				where conversation_id = ${work.conversationId}`;
			if (!binding) throw new Error("Expected Sandbox allocation");
			// 旧版本 Worker 每次都写一行不带指纹的审计，且属于当前 Sandbox。
			await client`insert into platform.conversation_audit_events
				(id, conversation_id, execution_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
				values (${"legacy-observed"}, ${work.conversationId}, null, 'agent-dispatch', 'actor-dispatch',
					'conversation.sandbox.observed', 'trace-legacy', 'request-legacy', clock_timestamp(),
					${client.json({ sandboxId: binding.sandbox_id, sessionGeneration: Number(binding.session_generation), resourceFence: 1, status: "unknown" })})`;
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			// 没有指纹的旧行不能证明证据没变：写审计并按基础延迟，而不是直接退避。
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 2,
			});
		} finally {
			await store.close();
		}
	});

	it("does not let a replacement Sandbox generation inherit the previous generation's audit or backoff (#2456)", async () => {
		const { work, itemId, store } = await seedSandboxPrepareIntent(
			"sandbox-backoff-generation",
		);
		try {
			for (let attempt = 1; attempt <= 12; attempt += 1)
				await recordSandboxAttempt(store, itemId, { status: "unknown" });
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 60,
				audits: 1,
			});
			// 会话重启：同一个 Conversation 换成新一代 Sandbox 绑定（新的 sandboxId 与
			// session generation），但原始证据相同（unknown、没有资源）。
			const replacement = randomUUID();
			await client`update platform.session_sandbox_allocations
				set sandbox_id = ${replacement}, resource_name = ${`sandbox-${replacement}`},
					workspace_scope = ${replacement}, session_generation = 2
				where conversation_id = ${work.conversationId}`;
			await client`update platform.conversations set session_generation = 2 where id = ${work.conversationId}`;
			await client`update platform.outbox_items
				set payload = payload || jsonb_build_object('sessionGeneration', 2)
				where id = ${itemId}`;
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			// 新 Sandbox 的首次观测必须自己写审计，并从基础延迟重新开始退避。
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 2,
			});
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 2,
			});
		} finally {
			await store.close();
		}
	});

	it("ignores a matching fingerprint left by another Sandbox identity (#2456)", async () => {
		const { work, itemId, store } = await seedSandboxPrepareIntent(
			"sandbox-backoff-foreign",
		);
		try {
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			// 把这条仍然带相同指纹的审计改写成“另一个 Sandbox 写的”：即使指纹字符串相同，
			// 它也不能证明当前 Sandbox 的证据没变，必须重新写审计并从基础延迟开始。
			await client`update platform.conversation_audit_events
				set details = details || jsonb_build_object('sandboxId', ${randomUUID()}::text)
				where conversation_id = ${work.conversationId} and action = 'conversation.sandbox.observed'`;
			await recordSandboxAttempt(store, itemId, { status: "unknown" });
			expect(await sandboxRetryState(itemId)).toMatchObject({
				delay_s: 1,
				audits: 2,
			});
		} finally {
			await store.close();
		}
	});

	it("persists an expired stop as unknown and keeps the stop open until a terminal response", async () => {
		const work = await seed("conversation.turn.stop.v1", {
			executionStatus: "processing",
			hostSessionRef: "original-stop-session",
		});
		await client`update platform.outbox_items
			set status = 'retry_scheduled', available_at = clock_timestamp() + interval '1 day'
			where id = ${work.itemId}`;
		await client`update platform.conversation_stops
			set confirmation_deadline = clock_timestamp() - interval '1 second'
			where execution_id = ${work.executionId}`;
		const store = open();
		try {
			expect(await store.findDispatchable({ limit: 20 })).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.turn.stop.v1",
			});
			const decision = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "expired-stop-worker",
				leaseDurationMs: 30_000,
			});
			if (decision.outcome !== "claimed")
				throw new Error(`Expected expired stop claim: ${decision.outcome}`);
			expect(decision.claim.executionStatus).toBe("unknown");
			expect(decision.claim.attemptCount).toBe(1);
			const [stop] = await client`
				select status, confirmation_timed_out_at
				from platform.conversation_stops where execution_id = ${work.executionId}`;
			expect(stop?.status).toBe("submitted");
			expect(stop?.confirmation_timed_out_at).not.toBeNull();
			const [event] = await client`
				select event_payload from platform.conversation_events
				where execution_id = ${work.executionId}
					and event_payload->>'reason' = 'STOP_CONFIRMATION_TIMEOUT'`;
			expect(event?.event_payload).toEqual({
				type: "task.status",
				status: "unknown",
				reason: "STOP_CONFIRMATION_TIMEOUT",
			});
			expect(
				await store.finish({
					claim: decision.claim,
					status: "succeeded",
					transition: { executionStatus: "processing" },
				}),
			).toBe(false);
			expect(
				await store.finish({
					claim: decision.claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_RECOVERY_TIMEOUT",
				}),
			).toBe(true);
			const [completedStop] = await client`
				select status from platform.conversation_stops where execution_id = ${work.executionId}`;
			expect(completedStop?.status).toBe("completed");
		} finally {
			await store.close();
		}
	});

	it("retains a managed Stop when the ordinary recovery budget is exhausted", async () => {
		const work = await seed("conversation.turn.stop.v1", {
			executionStatus: "processing",
			hostSessionRef: "executor-drain-session",
		});
		await client`update platform.conversation_stops
			set confirmation_deadline = clock_timestamp() - interval '1 second',
				executor_drain_required = true
			where execution_id = ${work.executionId}`;
		const store = open();
		try {
			const decision = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "executor-drain-worker",
				leaseDurationMs: 30_000,
			});
			expect(decision.outcome).toBe("claimed");
			if (decision.outcome !== "claimed") return;
			expect(decision.claim).toMatchObject({
				executionStatus: "unknown",
				stopPending: true,
				executorDrainPending: true,
			});
			expect(
				await store.finish({
					claim: decision.claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_RECOVERY_TIMEOUT",
				}),
			).toBe(false);
			const [unchanged] = await client`
				select execution.status as execution_status, stop.status as stop_status,
					conversation.status as conversation_status
				from platform.conversation_executions execution
				join platform.conversations conversation on conversation.id = execution.conversation_id
				join platform.conversation_stops stop using (execution_id)
				where execution.execution_id = ${work.executionId}
			`;
			expect(unchanged?.execution_status).toBe("unknown");
			expect(unchanged?.stop_status).toBe("submitted");
			expect(unchanged?.conversation_status).not.toBe("ready");
		} finally {
			await store.close();
		}
	});

	it.each([
		["stop-first", false],
		["claim-first", false],
		["stop-first", true],
		["claim-first", true],
		["budget-deferred", true],
		["authorized-retry", true],
	] as const)(
		"serializes never-prepared stop with first resource authorization (%s, Core %s)",
		async (order, core) => {
			const verified = await seedCapacityAgent("agent-dispatch", 8, "custom");
			await client`insert into platform.agent_configuration_revisions (agent_id, revision, source_reference, created_at, configuration)
			values ('agent-dispatch',4,'never-prepared',now(),${client.json(verified.verified.configuration)})`;
			await client`insert into platform.agent_owners (agent_id,owner_id,created_at) values ('agent-dispatch','actor-dispatch',now())`;
			const transaction = new PostgresConversationExecutionTransactionV1({
				databaseUrl,
			});
			const api = createConversationExecutionUseCaseV1({
				transaction,
				authorization: {
					async authorize() {
						return {
							outcome: "allowed",
							authority: {
								schemaVersion: 1,
								actorId: "actor-dispatch",
								agentId: "agent-dispatch",
								channelId: "web",
								authorizationRevision: "authorization-dispatch",
								supportsSupplementaryInstruction: false,
							},
						};
					},
				},
			});
			const managementStore = new PostgresAgentManagementTransactionV1({
				databaseUrl,
			});
			const management = createAgentManagementV1(managementStore);
			let active = true;
			const store = new PostgresConversationDispatchStoreV1({
				databaseUrl,
				sandboxPolicy: {
					namespace: core
						? "ack-community-m1-4405"
						: workloadTestPolicy.namespace,
					resourceConfigurationHash:
						workloadResourceConfigurationHashV1(workloadTestPolicy),
				},
				userDirectory: {
					async resolveUser(userId) {
						return {
							schemaVersion: 1,
							userId,
							accountStatus: active ? "active" : "disabled",
							organizationIds: [],
							authorizationRevision: "current",
						};
					},
				},
			});
			const actor = {
				schemaVersion: 1 as const,
				userId: "actor-dispatch",
				accountStatus: "active" as const,
				organizationIds: [],
				isAdministrator: false,
			};
			try {
				vi.stubEnv(
					"PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE",
					core ? "ack-community-m1-4405" : "",
				);
				const created = await api.createConversation({
					schemaVersion: 1,
					agentId: "agent-dispatch",
					idempotencyKey: "unprepared-create",
					requestId: "unprepared-create",
					traceId: "unprepared-create",
				});
				vi.stubEnv("PLATFORM_SIG_CORE_NEW_SESSIONS_NAMESPACE", "");
				if (created.outcome !== "accepted") throw new Error("Expected Session");
				const conversationId = created.result.conversationId;
				const request = {
					schemaVersion: 1 as const,
					itemId: `conversation:sandbox:${conversationId}:1`,
					workerId: "first-resource-worker",
					leaseDurationMs: 30_000,
				};
				if (order === "budget-deferred") {
					const resources = { cpuMillis: 1, memoryBytes: 1, storageBytes: 1 };
					const budget = {
						schemaVersion: 1,
						enabled: true,
						namespace: "previous-namespace",
						revision: 1,
						totalBudget: resources,
						resourceCosts: [
							{
								resourceConfigurationHash: workloadResourceConfigurationHashV1({
									...workloadTestPolicy,
									resources: {
										...workloadTestPolicy.resources,
										limits: {
											...workloadTestPolicy.resources.limits,
											cpu: "4000m",
										},
									},
								}),
								resources,
							},
						],
						profiles: [],
						maximumReserves: 1,
						maximumConcurrentCreates: 1,
						ttlMs: 1000,
						cooldownMs: 1000,
						failureBackoffMs: 60000,
					};
					await client`insert into platform.session_sandbox_budgets (namespace, revision, configuration, updated_at)
						values (${budget.namespace}, 1, ${client.json(budget)}, now())`;
					try {
						const reasons: SessionSandboxClaimWaitReasonV1[] = [];
						expect(
							await store.claimSandboxReconciliation(request, (reason) =>
								reasons.push(reason),
							),
						).toBeNull();
						expect(reasons).toEqual(["budget_configuration_unavailable"]);
						expect(
							await client`select status, attempt_count, delivery_fence::int from platform.outbox_items where id=${request.itemId}`,
						).toEqual([
							{
								status: "retry_scheduled",
								attempt_count: 0,
								delivery_fence: 0,
							},
						]);
					} finally {
						await client`delete from platform.session_sandbox_budgets where namespace=${budget.namespace}`;
					}
				}
				const stopCommand = {
					schemaVersion: 1 as const,
					command: "stop_agent" as const,
					agentId: "agent-dispatch",
					expectedRevision: 1,
					idempotencyKey: "first-stop",
					requestId: "first-stop",
					traceId: "first-stop",
				};
				if (order === "authorized-retry") {
					const claim = await store.claimSandboxReconciliation(request);
					if (!claim) throw new Error("Expected original authorization");
					await store.recordSandboxObservation({
						claim,
						observation: { status: "unknown", resources: [] },
					});
					expect(
						await client`select status, attempt_count, delivery_fence::int from platform.outbox_items where id=${request.itemId}`,
					).toEqual([
						{ status: "retry_scheduled", attempt_count: 1, delivery_fence: 1 },
					]);
					expect(
						await management.executeManagementCommand(stopCommand, actor),
					).toMatchObject({ outcome: "accepted" });
					const [intent] =
						await client`select status, payload from platform.outbox_items where id=${request.itemId}`;
					expect(intent?.status).toBe("pending");
					expect(intent?.payload.lifecycle.sourceState).toBeUndefined();
					expect(intent?.payload.lifecycle.source).toMatchObject({
						policy: claim.policy,
						resourceFence: claim.resourceFence,
					});
					return;
				}
				if (order === "stop-first") {
					await client.unsafe(`create function platform.fail_never_prepared_audit() returns trigger language plpgsql as $$
					begin if new.action = 'conversation.sandbox.never_prepared_stopped' then raise exception 'controlled audit failure'; end if; return new; end $$`);
					await client.unsafe(
						"create trigger fail_never_prepared_audit before insert on platform.audit_events for each row execute function platform.fail_never_prepared_audit()",
					);
					try {
						await expect(
							management.executeManagementCommand(stopCommand, actor),
						).rejects.toThrow();
					} finally {
						await client.unsafe(
							"drop trigger fail_never_prepared_audit on platform.audit_events",
						);
						await client.unsafe(
							"drop function platform.fail_never_prepared_audit()",
						);
					}
					expect(
						await client`select status,resource_fence::int as fence from platform.session_sandbox_allocations where conversation_id=${conversationId}`,
					).toEqual([{ status: "allocated", fence: 0 }]);
					expect(
						await client`select status,delivery_fence::int as fence,payload->'lifecycle' as lifecycle from platform.outbox_items where id=${request.itemId}`,
					).toEqual([{ status: "pending", fence: 0, lifecycle: null }]);
				}

				let stopPromise:
					| ReturnType<typeof management.executeManagementCommand>
					| undefined;
				let claimPromise:
					| ReturnType<typeof store.claimSandboxReconciliation>
					| undefined;
				await client.begin(async (blocker) => {
					const [owner] = await blocker<
						{ pid: number }[]
					>`select pg_backend_pid() as pid`;
					if (!owner) throw new Error("Expected blocker");
					await blocker`select id from platform.conversations where id = ${conversationId} for update`;
					if (order !== "claim-first")
						stopPromise = management.executeManagementCommand(
							stopCommand,
							actor,
						);
					else claimPromise = store.claimSandboxReconciliation(request);
					await expect
						.poll(
							async () =>
								(
									await client`select 1 from pg_stat_activity where ${owner.pid} = any(pg_blocking_pids(pid))`
								).length,
							{
								interval: 10,
								timeout: 1000,
								message:
									"Expected first operation holding Agent authority while waiting for Conversation",
							},
						)
						.toBeGreaterThan(0);
					if (order !== "claim-first")
						claimPromise = store.claimSandboxReconciliation(request);
					else
						stopPromise = management.executeManagementCommand(
							stopCommand,
							actor,
						);
				});
				expect(await stopPromise).toMatchObject({ outcome: "accepted" });
				const first = await claimPromise;
				const [stopped] =
					await client`select status,payload from platform.outbox_items where id=${request.itemId}`;
				if (order === "claim-first") {
					if (!first) throw new Error("Expected first preparation");
					expect(first.policy.podController).toBe(
						core ? "sig-core-v1.0.12" : undefined,
					);
					expect(stopped?.status).toBe("pending");
					expect(stopped?.payload.lifecycle.sourceState).toBeUndefined();
					expect(stopped?.payload.lifecycle.source).toMatchObject({
						resourceFence: 1,
						policy: first.policy,
						deployment: first.deployment,
						observation: null,
					});
					expect(
						await store.prepareSandboxReconciliation({
							claim: first,
							leaseDurationMs: 30_000,
						}),
					).toBe(false);
					return;
				}
				expect(first).toBeNull();
				expect(stopped).toMatchObject({
					status: "succeeded",
					payload: {
						lifecycle: {
							sourceState: "never-prepared",
							stopReceipt: null,
							source: {
								resourceFence: 0,
								policy: null,
								observation: null,
								deployment: null,
							},
						},
					},
				});
				expect(
					await client`select status,resource_fence::int as fence,resource_observation from platform.session_sandbox_allocations where conversation_id=${conversationId}`,
				).toEqual([
					{ status: "stopped", fence: 1, resource_observation: null },
				]);
				expect(
					await client`select count(*)::int as count from platform.audit_events where details->>'conversationId'=${conversationId} and action='conversation.sandbox.never_prepared_stopped'`,
				).toEqual([{ count: 1 }]);
				expect(
					await management.executeManagementCommand(
						{
							...stopCommand,
							command: "restart_agent",
							expectedRevision: 2,
							idempotencyKey: "first-restart",
						},
						actor,
					),
				).toMatchObject({ outcome: "accepted" });
				const target = structuredClone(verified);
				target.sourceLifecycleRevision = 6;
				target.fence = 6;
				target.revision = 6;
				target.candidate.deployment.workloadRevision = 6;
				target.candidate.deployment.fence = 6;
				target.verified.deployment.workloadRevision = 6;
				target.verified.deployment.fence = 6;
				await client`update platform.workload_reconciliations set revision=6,state=${client.json(target)} where agent_id='agent-dispatch'`;
				expect(
					await management.recordWorkloadObservation({
						schemaVersion: 1,
						observation: "service_ready",
						observationId: "first-ready",
						agentId: "agent-dispatch",
						expectedRevision: 3,
						workloadRevision: 6,
						fence: 6,
						requestId: "first-ready",
						traceId: "first-ready",
					}),
				).toMatchObject({ outcome: "accepted" });
				active = false;
				expect(await store.claimSandboxReconciliation(request)).toBeNull();
				active = true;
				const prepared = await store.claimSandboxReconciliation(request);
				if (!prepared)
					throw new Error("Expected first authorization after restart");
				expect(prepared.policy.podController).toBe(
					core ? "sig-core-v1.0.12" : undefined,
				);
				expect(prepared).toMatchObject({
					purpose: "prepare",
					resourceFence: 2,
					lifecycle: {
						sourceState: "never-prepared",
						preparation: { generation: 1, resourceFence: 2 },
						stopReceipt: null,
					},
				});
				expect(
					await store.prepareSandboxReconciliation({
						claim: prepared,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(
					await management.executeManagementCommand(
						{
							...stopCommand,
							expectedRevision: 4,
							idempotencyKey: "second-stop",
						},
						actor,
					),
				).toMatchObject({ outcome: "accepted" });
				const [next] =
					await client`select status,payload from platform.outbox_items where id=${request.itemId}`;
				expect(next?.status).toBe("pending");
				expect(next?.payload.lifecycle.sourceState).toBeUndefined();
				expect(next?.payload.lifecycle.source).toMatchObject({
					resourceFence: 2,
					policy: prepared.policy,
					deployment: prepared.deployment,
					observation: null,
				});
				expect(
					await store.prepareSandboxReconciliation({
						claim: prepared,
						leaseDurationMs: 30_000,
					}),
				).toBe(false);
				expect(
					await client`select count(*)::int as count from platform.conversation_executions`,
				).toEqual([{ count: 0 }]);
			} finally {
				vi.unstubAllEnvs();
				await Promise.all([
					transaction.close(),
					managementStore.close(),
					store.close(),
				]);
			}
		},
	);

	it.each([
		"recover",
		"restart-with-frozen-skill",
		"stop-during-prepare",
		"lost-observation",
		"restart-then-stop",
	] as const)(
		"rebuilds the same allocation and PVC only after durable stop proof and fresh business authority (%s)",
		{ timeout: 30_000 },
		async (mode) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
			});
			const [workload] =
				await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
			const verified = workload!.state;
			const skill = workloadSkillFixtureV1("agent-dispatch", 4);
			if (mode === "restart-with-frozen-skill") {
				for (const current of [verified.candidate, verified.verified])
					Object.assign(current.deployment, skill);
				await client`update platform.workload_reconciliations set state=${client.json(verified)} where agent_id='agent-dispatch'`;
			}
			await client`insert into platform.agent_owners (agent_id,owner_id,created_at) values ('agent-dispatch','owner-a',now()),('agent-dispatch','actor-dispatch',now())`;
			const policy = {
				namespace:
					mode === "restart-with-frozen-skill"
						? "agent-infra"
						: workloadTestPolicy.namespace,
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(workloadTestPolicy),
			};
			const sourcePolicy = {
				...policy,
				configurationRevision: 4,
				workloadRevision: 4,
				managementFence: 4,
				imageDigest: verified.verified.deployment.imageDigest,
			};
			const [allocation] =
				await client`select * from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`;
			const originalResources = allocation!.resource_observation.resources.map(
				(resource: {
					kind: string;
					name: string;
					uid: string;
					resourceVersion: string;
				}) => ({ ...resource, namespace: policy.namespace }),
			);
			await client`update platform.session_sandbox_allocations set resource_policy = ${client.json(sourcePolicy)}, resource_observation = ${client.json({ status: "ready", resources: originalResources })} where conversation_id = ${work.conversationId}`;
			if (mode === "lost-observation")
				await client`update platform.session_sandbox_allocations set resource_observation = null where conversation_id = ${work.conversationId}`;
			const managementStore = new PostgresAgentManagementTransactionV1({
				databaseUrl,
			});
			const management = createAgentManagementV1(managementStore);
			let active = true;
			const userDirectory = {
				async resolveUser(userId: string) {
					return {
						schemaVersion: 1 as const,
						userId,
						accountStatus: active ? ("active" as const) : ("disabled" as const),
						organizationIds: [],
						authorizationRevision: "directory-current",
					};
				},
			};
			const createStore = (
				sandboxPolicy: SessionSandboxWorkerPolicyV1 = policy,
			) =>
				new PostgresConversationDispatchStoreV1({
					databaseUrl,
					sandboxPolicy,
					userDirectory,
				});
			let store = createStore();
			const actor = {
				schemaVersion: 1 as const,
				userId: "owner-a",
				accountStatus: "active" as const,
				organizationIds: [],
				isAdministrator: false,
			};
			const request = {
				schemaVersion: 1 as const,
				itemId: `conversation:sandbox:${work.conversationId}:1`,
				workerId: randomUUID(),
				leaseDurationMs: 30_000,
			};
			if (mode === "restart-with-frozen-skill") {
				const payload = {
					schemaVersion: 1,
					conversationId: work.conversationId,
					sessionGeneration: 1,
					deployment: verified.verified.deployment,
					modelProjection: verified.verified.modelProjection ?? null,
				};
				await client`insert into platform.outbox_items (id,scope_type,scope_id,operation,payload,status,trace_id,request_id)
					values (${request.itemId},'conversation',${work.conversationId},'conversation.sandbox.reconcile.v1',${client.json(payload)},'succeeded','trace-test','request-test')
					on conflict(id) do update set payload=excluded.payload`;
			}
			try {
				expect(
					await management.executeManagementCommand(
						{
							schemaVersion: 1,
							command: "stop_agent",
							agentId: "agent-dispatch",
							expectedRevision: 1,
							idempotencyKey: "stop-for-rebuild",
							requestId: "stop",
							traceId: "stop",
						},
						actor,
					),
				).toMatchObject({ outcome: "accepted" });
				let drain: SessionSandboxReconciliationClaimV1 | null =
					await store.claimSandboxReconciliation(request);
				if (mode === "lost-observation") {
					if (!drain) throw new Error("Expected unobserved source claim");
					expect(drain.previousObservation).toBeNull();
					expect(
						await store.recordSandboxObservation({
							claim: drain,
							observation: { status: "unknown", resources: [] },
						}),
					).toBe("unknown");
					await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
					drain = await store.claimSandboxReconciliation(request);
					if (!drain) throw new Error("Expected missing source retry");
					const partial = {
						status: "observed" as const,
						resources: originalResources.filter(
							(resource: { kind: string }) =>
								resource.kind === "ServiceAccount",
						),
					};
					expect(
						await store.recordSandboxObservation({
							claim: drain,
							observation: partial,
						}),
					).toBe("unknown");
					expect(
						await store.prepareSandboxReconciliation({
							claim: drain,
							leaseDurationMs: 30_000,
						}),
					).toBe(false);
					const [partialRow] =
						await client`select status,resource_observation from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`;
					expect(partialRow).toMatchObject({
						status: "unknown",
						resource_observation: partial,
					});
					await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
					drain = await store.claimSandboxReconciliation(request);
					if (!drain) throw new Error("Expected partial source retry");
					expect(drain.lifecycle?.source.observation).toEqual(partial);
					expect(drain.lifecycle?.stopReceipt).toBeNull();
					expect(drain.purpose).toBe("drain");
					expect(
						await store.recordSandboxObservation({
							claim: drain,
							observation: { status: "observed", resources: originalResources },
						}),
					).toBe("unknown");
					expect(
						await store.prepareSandboxReconciliation({
							claim: drain,
							leaseDurationMs: 30_000,
						}),
					).toBe(false);
					await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
					drain = await store.claimSandboxReconciliation(request);
					expect(drain?.lifecycle?.source.observation).toEqual({
						status: "observed",
						resources: originalResources,
					});
				}
				if (!drain?.lifecycle?.source.observation)
					throw new Error("Expected drain source");
				const resources = drain.lifecycle.source.observation.resources;
				const service = resources.find(
					(resource) => resource.kind === "Service",
				)!;
				const deleteIntent = {
					schemaVersion: 1 as const,
					state: "delete-requested" as const,
					deleteAttemptId: "sandbox-delete-service",
					deleteAttempted: false,
					deleteCallResult: "not-attempted" as const,
					sourceGeneration: drain.lifecycle.source.sandbox.generation,
					resourceFence: drain.lifecycle.source.resourceFence,
					managementFence: drain.lifecycle.authority.managementFence,
					resource: service,
					preconditions: {
						uid: service.uid,
						resourceVersion: service.resourceVersion,
					},
				};
				expect(
					await store.recordSandboxDeletionProgress({
						claim: drain,
						progress: {
							...deleteIntent,
							state: "absent",
							absence: {
								kind: service.kind,
								namespace: service.namespace,
								name: service.name,
							},
						},
						leaseDurationMs: 30_000,
					}),
				).toEqual({ status: "stale" });

				expect(
					await store.recordSandboxDeletionProgress({
						claim: drain,
						progress: {
							...deleteIntent,
							resource: { ...service, resourceVersion: "unobserved-version" },
							preconditions: {
								...deleteIntent.preconditions,
								resourceVersion: "unobserved-version",
							},
						},
						leaseDurationMs: 30_000,
					}),
				).toEqual({ status: "stale" });
				const pod = resources.find((resource) => resource.kind === "Pod");
				if (!pod) throw new Error("Expected original Pod identity");
				expect(pod.controllerUid).toBeUndefined();
				expect(
					await store.recordSandboxDeletionProgress({
						claim: drain,
						progress: {
							...deleteIntent,
							deleteAttemptId: "sandbox-delete-pod",
							resource: { ...pod, controllerUid: "unobserved-controller" },
							preconditions: {
								uid: pod.uid,
								resourceVersion: pod.resourceVersion,
							},
						},
						leaseDurationMs: 30_000,
					}),
				).toEqual({ status: "stale" });

				const [beforeIntent] =
					await client`select payload from platform.outbox_items where id = ${request.itemId}`;
				expect(beforeIntent?.payload.lifecycle.deletionProgress ?? []).toEqual(
					[],
				);

				const intentResult = await store.recordSandboxDeletionProgress({
					claim: drain,
					progress: deleteIntent,
					leaseDurationMs: 30_000,
				});
				expect(intentResult.status).toBe("committed");
				if (intentResult.status !== "committed")
					throw new Error("Expected delete intent claim refresh");
				drain = intentResult.claim;
				// A fresh process must recover the original intent after lease takeover.
				const oldClaim = drain;
				await store.close();
				store = createStore();
				await client`update platform.outbox_items set lease_expires_at = now() - interval '1 second' where id = ${request.itemId}`;
				drain = await store.claimSandboxReconciliation({
					...request,
					workerId: "recovery-worker",
				});
				if (!drain?.lifecycle) throw new Error("Expected reclaimed intent");
				expect(drain.deliveryFence).toBeGreaterThan(oldClaim.deliveryFence);
				expect(drain.lifecycle.deletionProgress).toEqual([deleteIntent]);
				expect(
					await store.recordSandboxDeletionProgress({
						claim: oldClaim,
						progress: deleteIntent,
						leaseDurationMs: 30_000,
					}),
				).toEqual({ status: "stale" });
				for (const progress of [
					{ ...deleteIntent, deleteAttemptId: "replacement-attempt" },
					{ ...deleteIntent, resourceFence: deleteIntent.resourceFence + 1 },
					{
						...deleteIntent,
						managementFence: deleteIntent.managementFence + 1,
					},
					{
						...deleteIntent,
						sourceGeneration: deleteIntent.sourceGeneration + 1,
					},
					{
						...deleteIntent,
						resource: { ...service, resourceVersion: "later-version" },
						preconditions: {
							...deleteIntent.preconditions,
							resourceVersion: "later-version",
						},
					},
					{
						...deleteIntent,
						resource: { ...service, uid: "same-name-new-uid" },
						preconditions: {
							...deleteIntent.preconditions,
							uid: "same-name-new-uid",
						},
					},
				])
					expect(
						await store.recordSandboxDeletionProgress({
							claim: drain,
							progress,
							leaseDurationMs: 30_000,
						}),
					).toEqual({ status: "stale" });

				if (mode === "recover") {
					// A terminating readback may advance the object's RV, not the original DELETE conditions.
					expect(
						await store.recordSandboxObservation({
							claim: drain,
							observation: {
								status: "observed",
								resources: resources.map((resource) =>
									resource.kind === "Service"
										? { ...resource, resourceVersion: "terminating-version" }
										: resource,
								),
							},
						}),
					).toBe("unknown");
					await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
					drain = await store.claimSandboxReconciliation(request);
					if (!drain?.lifecycle)
						throw new Error(
							"Expected original attempt after updated observation",
						);
					expect(drain.lifecycle.deletionProgress).toEqual([deleteIntent]);
					expect(drain.lifecycle.source.observation?.resources).toContainEqual({
						...service,
						resourceVersion: "terminating-version",
					});
				}

				const attemptResult = await store.recordSandboxDeletionProgress({
					claim: drain,
					progress: {
						...deleteIntent,
						state: "unknown",
						deleteAttempted: true,
						deleteCallResult: "unknown",
					},
					leaseDurationMs: 30_000,
				});
				expect(attemptResult.status).toBe("committed");
				if (attemptResult.status !== "committed")
					throw new Error("Expected delete attempt claim refresh");
				drain = attemptResult.claim;
				await store.close();
				store = createStore();
				await client`update platform.outbox_items set lease_expires_at = now() - interval '1 second' where id = ${request.itemId}`;
				drain = await store.claimSandboxReconciliation({
					...request,
					workerId: "partial-recovery-worker",
				});
				if (!drain?.lifecycle)
					throw new Error("Expected partial deletion recovery");
				expect(drain.lifecycle.deletionProgress).toMatchObject([
					{
						deleteAttemptId: deleteIntent.deleteAttemptId,
						deleteCallResult: "unknown",
					},
				]);

				for (const resource of resources.filter(
					(resource) => resource.kind !== "PersistentVolumeClaim",
				)) {
					const intent = {
						...deleteIntent,
						deleteAttemptId: `sandbox-delete-${resource.kind}`,
						resource,
						preconditions: {
							uid: resource.uid,
							resourceVersion: resource.resourceVersion,
						},
					};
					const saved = drain.lifecycle!.deletionProgress?.find(
						(entry) => entry.resource.kind === resource.kind,
					);
					if (!saved) {
						const result = await store.recordSandboxDeletionProgress({
							claim: drain,
							progress: intent,
							leaseDurationMs: 30_000,
						});
						if (result.status !== "committed")
							throw new Error("Expected original intent");
						drain = result.claim;
					}
					const result = await store.recordSandboxDeletionProgress({
						claim: drain,
						progress: {
							...(saved ?? intent),
							state: "absent",
							deleteAttempted: resource.kind !== "NetworkPolicy",
							deleteCallResult:
								resource.kind === "NetworkPolicy"
									? "not-attempted"
									: saved
										? "unknown"
										: "acknowledged",
							absence: {
								kind: resource.kind,
								namespace: resource.namespace,
								name: resource.name,
							},
						},
						leaseDurationMs: 30_000,
					});
					if (result.status !== "committed")
						throw new Error("Expected durable absence");
					drain = result.claim;
				}
				if (!drain?.lifecycle)
					throw new Error("Expected completed progress lifecycle");
				const pvc = resources.find(
					(resource) => resource.kind === "PersistentVolumeClaim",
				)!;
				const receipt = {
					schemaVersion: 1 as const,
					sandboxId: drain.sandbox.sandboxId,
					sessionId: drain.sandbox.sessionId,
					sourceGeneration: drain.lifecycle.source.sandbox.generation,
					sourceResourceFence: drain.lifecycle.source.resourceFence,
					targetGeneration: drain.sandbox.generation,
					targetResourceFence: drain.resourceFence,
					removed: resources
						.filter((resource) => resource.kind !== "PersistentVolumeClaim")
						.map((resource) => ({
							resource,
							preconditions: {
								uid: resource.uid,
								resourceVersion: resource.resourceVersion,
							},
							absence: {
								kind: resource.kind,
								namespace: resource.namespace,
								name: resource.name,
							},
						})),
					retainedPVC: pvc,
				};
				expect(
					await store.recordSandboxObservation({
						claim: drain,
						observation: {
							status: "stopped",
							resources: [pvc],
							sourceStop: receipt,
						},
					}),
				).toBe("committed");
				const [completed] =
					await client`select payload from platform.outbox_items where id = ${request.itemId}`;
				expect(completed?.payload.lifecycle.deletionProgress).toEqual(
					drain.lifecycle.deletionProgress,
				);
				expect(completed?.payload.lifecycle.deletionProgress).toContainEqual(
					expect.objectContaining({
						resource: expect.objectContaining({ kind: "NetworkPolicy" }),
						state: "absent",
						deleteCallResult: "not-attempted",
						deleteAttempted: false,
					}),
				);

				expect(
					await management.executeManagementCommand(
						{
							schemaVersion: 1,
							command: "restart_agent",
							agentId: "agent-dispatch",
							expectedRevision: 2,
							idempotencyKey: "restart-after-stop",
							requestId: "restart",
							traceId: "restart",
						},
						actor,
					),
				).toMatchObject({ outcome: "accepted" });
				if (mode === "restart-then-stop") {
					// #2985：重启后还没准备替换就再次停止。回执已证明停止，认领时直接结束，
					// 不再停在 pending。
					expect(
						await management.executeManagementCommand(
							{
								schemaVersion: 1,
								command: "stop_agent",
								agentId: "agent-dispatch",
								expectedRevision: 3,
								idempotencyKey: "stop-again-before-prepare",
								requestId: "stop-again",
								traceId: "stop-again",
							},
							actor,
						),
					).toMatchObject({ outcome: "accepted" });
					const [pending] =
						await client`select status, payload from platform.outbox_items where id = ${request.itemId}`;
					expect(pending?.status).toBe("pending");
					expect(pending?.payload.lifecycle.stopReceipt).toEqual(receipt);
					// 观测里出现了回执之外的资源：回执不再能证明停止，不结束。
					const [current] =
						await client`select resource_observation from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`;
					const pod = resources.find((resource) => resource.kind === "Pod");
					if (!pod) throw new Error("Expected source Pod");
					await client`update platform.session_sandbox_allocations
						set resource_observation = ${client.json({
							status: "stopped",
							resources: [pvc, pod],
						} as unknown as Parameters<typeof client.json>[0])}
						where conversation_id = ${work.conversationId}`;
					expect(await store.claimSandboxReconciliation(request)).toBeNull();
					const [held] =
						await client`select status from platform.outbox_items where id = ${request.itemId}`;
					expect(held?.status).toBe("pending");
					await client`update platform.session_sandbox_allocations
						set resource_observation = ${client.json(current?.resource_observation)}
						where conversation_id = ${work.conversationId}`;
					// 回执本身不再通过 Core 判定（来源 fence 不符）：同样不结束。
					await client`update platform.outbox_items
						set payload = jsonb_set(payload, '{lifecycle,stopReceipt,sourceResourceFence}', '999')
						where id = ${request.itemId}`;
					expect(await store.claimSandboxReconciliation(request)).toBeNull();
					const [rejected] =
						await client`select status from platform.outbox_items where id = ${request.itemId}`;
					expect(rejected?.status).toBe("pending");
					await client`update platform.outbox_items
						set payload = ${client.json(pending?.payload)}
						where id = ${request.itemId}`;
					expect(await store.claimSandboxReconciliation(request)).toBeNull();
					const [settled] = await client`
						select o.status, s.status as allocation_status, s.desired_state, s.resource_observation
						from platform.outbox_items o
						join platform.session_sandbox_allocations s on s.conversation_id = o.scope_id
						where o.id = ${request.itemId}`;
					expect(settled).toMatchObject({
						status: "succeeded",
						allocation_status: "stopped",
						desired_state: "stopped",
						resource_observation: { status: "stopped", resources: [pvc] },
					});
					const scope = {
						clusterId: "retained-stop-test",
						namespace: policy.namespace,
					};
					const operations = new PostgresOperationsResourceStoreV2({
						databaseUrl,
						scope,
					});
					try {
						const {
							sandboxId,
							sessionId: conversationId,
							agentId,
							generation,
						} = drain.sandbox;
						const quantity = {
							cpuCores: null,
							memoryBytes: null,
							storageBytes: null,
							ephemeralStorageBytes: null,
						};
						const [clock] = await client<
							{ at: Date }[]
						>`select clock_timestamp() as at`;
						if (!clock) throw new Error("Missing fixture clock");
						const at = clock.at.getTime();
						const [beforeAccounting] = await client`select
							(select jsonb_agg(to_jsonb(c)) from platform.session_sandbox_resource_charges c) as charges,
							(select jsonb_agg(to_jsonb(r)) from platform.session_sandbox_reserves r) as reserves`;
						let sample = 0;
						const readRequests = async (
							options: {
								conflict?: boolean;
								wrongPvc?: boolean;
								pods?: "missing" | "stale" | "truncated";
								claimsMissing?: boolean;
							} = {},
						) => {
							const now = new Date(at + ++sample).toISOString();
							const snapshot = emptyOperationsResourcesV2(scope, now);
							const claim = {
								...pvc,
								uid: options.wrongPvc ? "foreign-pvc" : pvc.uid,
								kind: "PersistentVolumeClaim" as const,
								ownerUid: null,
								ownerGeneration: null,
								agentId,
								agentName: null,
								sessionId: conversationId,
								sandboxId,
								generation,
								revision: sourcePolicy.configurationRevision,
								workloadRevision: null,
								resourceFence: receipt.sourceResourceFence,
								ownership: "unknown" as const,
								ownershipReason: null,
								role: "sandbox" as const,
								nodeName: null,
								phase: "Bound",
								ready: null,
								restarts: 0,
								reason: null,
								observedAt: now,
								identityObservedAt: now,
								usage: quantity,
								requests: { ...quantity, storageBytes: 8192 },
								limits: quantity,
								containers: [],
								images: [],
								retainedStorage: false,
							};
							snapshot.resources = [claim];
							if (options.conflict)
								snapshot.resources.push({
									...claim,
									kind: "Pod",
									name: pod.name,
									uid: "conflicting-pod",
									phase: "Running",
									requests: { ...quantity, cpuCores: 4, memoryBytes: 16384 },
									sandboxId: null,
								});
							snapshot.truncated = options.pods === "truncated";
							await operations.write(snapshot, {
								podsObservedAt: options.pods
									? options.pods === "stale"
										? new Date(at - 120_000).toISOString()
										: null
									: now,
								claimsObservedAt: options.claimsMissing ? null : now,
							});
							return (await operations.read({ includeSessionRequests: true }))
								.budget;
						};
						expect(await readRequests()).toMatchObject({
							counts: { sessions: 1, retainedStorage: 1 },
							sessionUsage: { cpuCores: 0, memoryBytes: 0, storageBytes: 8192 },
							sessionRequestCoverage: {
								cpuCores: 1,
								memoryBytes: 1,
								storageBytes: 1,
							},
							unaccountedCount: 0,
						});
						for (const options of [
							{ conflict: true },
							{ pods: "missing" },
							{ pods: "stale" },
							{ pods: "truncated" },
						] as const) {
							expect(await readRequests(options)).toMatchObject({
								sessionUsage: {
									cpuCores: null,
									memoryBytes: null,
									storageBytes: 8192,
								},
							});
						}
						for (const options of [
							{ wrongPvc: true },
							{ claimsMissing: true },
						]) {
							expect(await readRequests(options)).toMatchObject({
								sessionUsage: {
									cpuCores: null,
									memoryBytes: null,
									storageBytes: null,
								},
							});
						}
						await client`insert into platform.outbox_items
							(id,scope_type,scope_id,operation,payload,status,trace_id)
							select id || ':ambiguous',scope_type,scope_id,operation,payload,status,trace_id
							from platform.outbox_items where id=${request.itemId}`;
						expect(await readRequests()).toMatchObject({
							sessionUsage: {
								cpuCores: null,
								memoryBytes: null,
								storageBytes: 8192,
							},
						});
						await client`delete from platform.outbox_items where id=${`${request.itemId}:ambiguous`}`;
						for (const [path, value] of [
							[["lifecycle", "stopReceipt", "sourceResourceFence"], 999],
							[["lifecycle", "authority", "managementFence"], 999],
							[
								["lifecycle", "preparation"],
								{ generation, resourceFence: receipt.targetResourceFence + 1 },
							],
						] as const) {
							await client`update platform.outbox_items
								set payload=jsonb_set(payload,${[...path]}::text[],${client.json(value)})
								where id=${request.itemId}`;
							expect(await readRequests()).toMatchObject({
								sessionUsage: {
									cpuCores: null,
									memoryBytes: null,
									storageBytes: 8192,
								},
							});
							await client`update platform.outbox_items set payload=${client.json(pending?.payload)} where id=${request.itemId}`;
						}
						const [presentObservation] =
							await client`select resource_observation
							from platform.session_sandbox_allocations where sandbox_id=${sandboxId}`;
						if (!presentObservation)
							throw new Error("Missing stop observation");
						await client`update platform.session_sandbox_allocations set resource_observation=
							jsonb_set(resource_observation,'{resources,0,uid}','"foreign-receipt-pvc"'::jsonb)
							where sandbox_id=${sandboxId}`;
						expect(await readRequests()).toMatchObject({
							sessionUsage: {
								cpuCores: null,
								memoryBytes: null,
								storageBytes: null,
							},
						});
						await client`update platform.session_sandbox_allocations
							set resource_observation=${client.json(presentObservation.resource_observation)}
							where sandbox_id=${sandboxId}`;
						const [afterAccounting] = await client`select
							(select jsonb_agg(to_jsonb(c)) from platform.session_sandbox_resource_charges c) as charges,
							(select jsonb_agg(to_jsonb(r)) from platform.session_sandbox_reserves r) as reserves`;
						expect(afterAccounting).toEqual(beforeAccounting);
						await client`update platform.outbox_items set status='pending' where id=${request.itemId}`;
						expect(await readRequests()).toMatchObject({
							sessionUsage: {
								cpuCores: null,
								memoryBytes: null,
								storageBytes: 8192,
							},
						});
					} finally {
						await operations.close();
					}

					return;
				}
				// Original verified Workload is a controlled receiver fixture, not runtime acceptance.
				const target = structuredClone(verified);
				target.sourceLifecycleRevision = 6;
				target.fence = 6;
				target.revision = 6;
				target.candidate.deployment.workloadRevision = 6;
				target.candidate.deployment.fence = 6;
				target.verified.deployment.workloadRevision = 6;
				target.verified.deployment.fence = 6;
				if (mode === "restart-with-frozen-skill") {
					const acsResourceHash = workloadResourceConfigurationHashV1({
						...workloadTestPolicy,
						sessionRuntimePlacement: { compute: "acs", architecture: "amd64" },
					});
					await store.close();
					store = createStore({
						...policy,
						resourceConfigurationHash: acsResourceHash,
						retainedCapacityCurrent: (hash, capacity) =>
							hash === sourcePolicy.resourceConfigurationHash &&
							capacity.resourceConfigurationHash === acsResourceHash,
					});
					for (const current of [target.candidate, target.verified]) {
						current.executionCapacity.resourceConfigurationHash =
							acsResourceHash;
						Object.assign(current.deployment, {
							persistentVolume: null,
							skillDeliveryImage: `registry.example.test/worker@sha256:${"c".repeat(64)}`,
						});
					}
				}
				await client`update platform.workload_reconciliations set revision = 6, state = ${client.json(target)} where agent_id = 'agent-dispatch'`;
				expect(
					await management.recordWorkloadObservation({
						schemaVersion: 1,
						observation: "service_ready",
						observationId: "restarted-ready",
						agentId: "agent-dispatch",
						expectedRevision: 3,
						workloadRevision: 6,
						fence: 6,
						requestId: "observed",
						traceId: "observed",
					}),
				).toMatchObject({ outcome: "accepted" });
				active = false;
				expect(await store.claimSandboxReconciliation(request)).toBeNull();
				active = true;
				await client`update platform.conversation_executions set status = 'unknown' where execution_id = ${work.executionId}`;
				expect(await store.claimSandboxReconciliation(request)).toBeNull();
				await client`update platform.conversation_executions set status = 'completed' where execution_id = ${work.executionId}`;
				const replacement = await store.claimSandboxReconciliation(request);
				if (!replacement?.deployment)
					throw new Error("Expected authorized replacement preparation");
				expect(replacement).toMatchObject({
					purpose: "prepare",
					desiredState: "running",
					sandbox: drain.sandbox,
					resourceFence: 3,
					previousObservation: { status: "stopped", resources: [pvc] },
					lifecycle: { source: drain.lifecycle.source, stopReceipt: receipt },
				});
				expect(replacement.authorization).not.toBeNull();
				if (mode === "restart-with-frozen-skill") {
					const expectedSkillSource = {
						...skill,
						agentId: "agent-dispatch",
						configRevision: 4,
						persistentVolume: verified.verified.deployment.persistentVolume,
					};
					expect(replacement.deployment).toMatchObject({
						persistentVolume: null,
						workloadRevision: 6,
					});
					expect(replacement.policy.resourceConfigurationHash).toBe(
						sourcePolicy.resourceConfigurationHash,
					);
					expect(replacement.policy.frozenSkillSource).toEqual(
						expectedSkillSource,
					);
					const [resumed] =
						await client`select resource_policy from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`;
					expect(resumed?.resource_policy?.resourceConfigurationHash).toBe(
						sourcePolicy.resourceConfigurationHash,
					);
					expect(resumed?.resource_policy?.frozenSkillSource).toEqual(
						expectedSkillSource,
					);
					const original = {
						resourceConfigurationHash: sourcePolicy.resourceConfigurationHash,
						imageDigest: replacement.policy.imageDigest,
						sourceSha: "1".repeat(40),
						compute: "eci" as const,
					};
					const release = {
						revision: 4,
						sourceSha: original.sourceSha,
						receiptSha256: "2".repeat(64),
					};
					const installation: SessionRecoveryInstallationV1 = {
						clusterUid: randomUUID(),
						namespaceUid: randomUUID(),
						deployed: release,
						deploymentIdentity:
							"system:serviceaccount:agent-infra-deployer:production-deployer",
						scopes: [],
						configurationSha256: "3".repeat(64),
						observedAt: new Date().toISOString(),
						historyComplete: true,
						history: [
							{
								...original,
								releaseReceiptSha256: release.receiptSha256,
								capacityEvidenceSha256: "4".repeat(64),
								templateAdoptionSha256: "5".repeat(64),
							},
						],
					};
					const currentCapacity = target.verified.executionCapacity;
					const reader = createPostgresSessionComputeRecoveryReaderV1(
						client,
						userDirectory,
					);
					const pod = {
						component: "platform-worker" as const,
						sha256: "b".repeat(64),
						podUid: randomUUID(),
						configurationSha256: "6".repeat(64),
						admissions: [],
						retainedCapacity: [
							{
								...original,
								resourceProfileRef: currentCapacity.resourceProfileRef,
								maximumConcurrentExecutions:
									currentCapacity.maximumConcurrentExecutions,
								verifiedResourceHashes: [
									currentCapacity.resourceConfigurationHash,
								],
							},
						],
					};
					let witnessedFence = replacement.deliveryFence + 1;
					const observe = (leaseOwner: string) =>
						startSessionRecoveryWriterObservationV1(
							client,
							{
								component: pod.component,
								podUid: pod.podUid,
								configurationSha256: pod.configurationSha256,
								leaseOwner,
							},
							() => ({
								accepting: true,
								continuing: true,
								conversationClaims: [
									sessionRecoveryClaimSha256V1(request.itemId, witnessedFence),
								],
							}),
						);
					let closeObservation = observe(request.workerId);
					const projectWriter = async () =>
						(
							await reader.read([original], installation, {
								pods: [pod],
								future: [],
								fenced: [],
							})
						).bindings[0]?.writer;
					try {
						expect(await projectWriter()).toBe("unknown");
						witnessedFence = replacement.deliveryFence;
						expect(await projectWriter()).toBe("present");
						active = false;
						expect(await projectWriter()).toBe("unknown");
						active = true;
						await closeObservation();
						closeObservation = observe(randomUUID());
						expect(await projectWriter()).toBe("unknown");
						const [lease] =
							await client`select lease_expires_at, available_at from platform.outbox_items where id = ${request.itemId}`;
						await client`update platform.outbox_items set lease_expires_at = now() - interval '1 second' where id = ${request.itemId}`;
						expect(await projectWriter()).toBe("present");
						await client`update platform.outbox_items set status = 'pending', available_at = now(), lease_owner = null, lease_expires_at = null where id = ${request.itemId}`;
						expect(await projectWriter()).toBe("present");
						await client`update platform.outbox_items set status = 'retry_scheduled', available_at = now() + interval '30 seconds', lease_owner = null, lease_expires_at = null where id = ${request.itemId}`;
						expect(await projectWriter()).toBe("unknown");
						await client`update platform.outbox_items set available_at = now() - interval '1 second' where id = ${request.itemId}`;
						expect(await projectWriter()).toBe("present");
						await client`update platform.outbox_items set status = 'processing', lease_owner = ${request.workerId}, lease_expires_at = ${lease!.lease_expires_at}, available_at = ${lease!.available_at} where id = ${request.itemId}`;
					} finally {
						await closeObservation();
					}
				}
				if (mode === "stop-during-prepare") {
					expect(
						await management.executeManagementCommand(
							{
								schemaVersion: 1,
								command: "stop_agent",
								agentId: "agent-dispatch",
								expectedRevision: 4,
								idempotencyKey: "stop-new-source",
								requestId: "stop-new",
								traceId: "stop-new",
							},
							actor,
						),
					).toMatchObject({ outcome: "accepted" });
					const [stopping] =
						await client`select payload from platform.outbox_items where id = ${request.itemId}`;
					expect(stopping?.payload.lifecycle).toMatchObject({
						source: {
							resourceFence: replacement.resourceFence,
							policy: replacement.policy,
						},
						stopReceipt: null,
					});
					expect(
						await store.prepareSandboxReconciliation({
							claim: replacement,
							leaseDurationMs: 30_000,
						}),
					).toBe(false);
					// #2995：替换准备已在来源 fence 下建出资源但观测没有提交。来源观测仍是上一轮的
					// 停止观测；Worker 读到这些归属资源后交回的证据必须被采纳，之后按完整来源删除。
					expect(stopping?.payload.lifecycle.source.observation).toMatchObject({
						status: "stopped",
						resources: [pvc],
					});
					const replacementResources = resources.map((resource) =>
						resource.kind === "PersistentVolumeClaim"
							? { ...resource, resourceVersion: "restamped" }
							: {
									...resource,
									uid: `replacement-${resource.uid}`,
									resourceVersion: "2",
								},
					);
					await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
					const claimedStop = await store.claimSandboxReconciliation(request);
					if (!claimedStop)
						throw new Error("Expected drain of the interrupted replacement");
					let stop: SessionSandboxReconciliationClaimV1 = claimedStop;
					expect(stop).toMatchObject({
						purpose: "drain",
						drainComputeAllowed: true,
					});
					expect(
						await store.recordSandboxObservation({
							claim: stop,
							observation: {
								status: "observed",
								resources: replacementResources,
							},
						}),
					).toBe("unknown");
					await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
					const refinedStop = await store.claimSandboxReconciliation(request);
					if (!refinedStop?.lifecycle)
						throw new Error("Expected refined drain");
					stop = refinedStop;
					expect(refinedStop.lifecycle.source.observation).toEqual({
						status: "observed",
						resources: replacementResources,
					});
					for (const resource of replacementResources.filter(
						(resource) => resource.kind !== "PersistentVolumeClaim",
					)) {
						const intent = {
							schemaVersion: 1 as const,
							state: "delete-requested" as const,
							deleteAttemptId: `replacement-delete-${resource.kind}`,
							deleteAttempted: false,
							deleteCallResult: "not-attempted" as const,
							sourceGeneration: refinedStop.lifecycle.source.sandbox.generation,
							resourceFence: refinedStop.lifecycle.source.resourceFence,
							managementFence: refinedStop.lifecycle.authority.managementFence,
							resource,
							preconditions: {
								uid: resource.uid,
								resourceVersion: resource.resourceVersion,
							},
						};
						for (const progress of [
							intent,
							{
								...intent,
								state: "absent" as const,
								deleteAttempted: true,
								deleteCallResult: "acknowledged" as const,
								absence: {
									kind: resource.kind,
									namespace: resource.namespace,
									name: resource.name,
								},
							},
						]) {
							const result = await store.recordSandboxDeletionProgress({
								claim: stop,
								progress,
								leaseDurationMs: 30_000,
							});
							if (result.status !== "committed")
								throw new Error(`Expected ${resource.kind} progress`);
							stop = result.claim;
						}
					}
					if (!stop.lifecycle) throw new Error("Expected drain lifecycle");
					const retainedPVC = replacementResources.find(
						(resource) => resource.kind === "PersistentVolumeClaim",
					);
					if (!retainedPVC) throw new Error("Expected retained PVC");
					expect(
						await store.recordSandboxObservation({
							claim: stop,
							observation: {
								status: "stopped",
								resources: [retainedPVC],
								sourceStop: {
									schemaVersion: 1,
									sandboxId: stop.sandbox.sandboxId,
									sessionId: stop.sandbox.sessionId,
									sourceGeneration: stop.lifecycle.source.sandbox.generation,
									sourceResourceFence: stop.lifecycle.source.resourceFence,
									targetGeneration: stop.sandbox.generation,
									targetResourceFence: stop.resourceFence,
									removed: replacementResources
										.filter(
											(resource) => resource.kind !== "PersistentVolumeClaim",
										)
										.map((resource) => ({
											resource,
											preconditions: {
												uid: resource.uid,
												resourceVersion: resource.resourceVersion,
											},
											absence: {
												kind: resource.kind,
												namespace: resource.namespace,
												name: resource.name,
											},
										})),
									retainedPVC,
								},
							},
						}),
					).toBe("committed");
					const [drained] = await client`
						select o.status, s.status as allocation_status, s.desired_state
						from platform.outbox_items o
						join platform.session_sandbox_allocations s on s.conversation_id = o.scope_id
						where o.id = ${request.itemId}`;
					expect(drained).toMatchObject({
						status: "succeeded",
						allocation_status: "stopped",
						desired_state: "stopped",
					});
					return;
				}
				expect(replacement.policy).toMatchObject({
					managementFence: 6,
					workloadRevision: 6,
				});
				expect(
					await store.prepareSandboxReconciliation({
						claim: replacement,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				const newResources = resources.map((resource) =>
					resource.kind === "PersistentVolumeClaim"
						? resource
						: { ...resource, uid: `new-${resource.uid}`, resourceVersion: "2" },
				);
				expect(
					await store.recordSandboxObservation({
						claim: replacement,
						observation: {
							status: "ready",
							resources: newResources.map((resource) =>
								resource.kind === "PersistentVolumeClaim"
									? { ...resource, uid: "foreign-volume" }
									: resource,
							),
						},
					}),
				).toBe("unknown");
				await client`update platform.outbox_items set available_at = now() where id = ${request.itemId}`;
				const retry = await store.claimSandboxReconciliation(request);
				if (!retry) throw new Error("Expected original replacement retry");
				expect(
					await store.recordSandboxObservation({
						claim: retry,
						observation: { status: "ready", resources: newResources },
					}),
				).toBe("committed");
				expect(
					await client`select sandbox_id, workspace_scope, session_generation::int, status from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`,
				).toEqual([
					{
						sandbox_id: allocation!.sandbox_id,
						workspace_scope: allocation!.workspace_scope,
						session_generation: 1,
						status: "ready",
					},
				]);
				expect(
					await client`select count(*)::int as count from platform.outbox_items where scope_id = ${work.conversationId} and operation = 'conversation.sandbox.reconcile.v1'`,
				).toEqual([{ count: 1 }]);
				expect(
					await client`select status from platform.conversation_executions where execution_id = ${work.executionId}`,
				).toEqual([{ status: "completed" }]);
			} finally {
				await Promise.all([store.close(), managementStore.close()]);
			}
		},
	);

	it("prepares a new Session after configuration changes advance only the Workload revision (#1480)", async () => {
		await seedCapacityAgent("agent-dispatch", 8, "custom");
		// A configuration change re-verifies the Workload (revision 7) while the
		// management lifecycle stays at revision 4: two independent counters.
		const setRevisions = (input: {
			verified: number;
			deployment: number;
			lifecycle: number;
			management: number;
		}) =>
			client.begin(async (tx) => {
				await tx`update platform.workload_reconciliations set revision = ${input.deployment}, state = state
					|| jsonb_build_object('revision', ${input.deployment}::int, 'verifiedRevision', ${input.verified}::int,
						'sourceLifecycleRevision', ${input.lifecycle}::int)
					|| jsonb_build_object(
						'candidate', jsonb_set(state->'candidate', '{deployment,workloadRevision}', to_jsonb(${input.deployment}::int)),
						'verified', jsonb_set(state->'verified', '{deployment,workloadRevision}', to_jsonb(${input.deployment}::int)))
					where agent_id = 'agent-dispatch'`;
				await tx`update platform.agent_applications set workload_revision = ${input.management} where agent_id = 'agent-dispatch'`;
			});
		const [seeded] =
			await client`select state->'verified'->'configuration' as configuration from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		await client`insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
			values ('agent-dispatch', 4, 'revision-test-source', now(), ${client.json(seeded?.configuration)})`;
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-dispatch', 'actor-dispatch', now()), ('agent-dispatch', 'owner-a', now())`;
		const transaction = new PostgresConversationExecutionTransactionV1({
			databaseUrl,
		});
		const api = createConversationExecutionUseCaseV1({
			transaction,
			authorization: {
				async authorize() {
					return {
						outcome: "allowed",
						authority: {
							schemaVersion: 1,
							actorId: "actor-dispatch",
							agentId: "agent-dispatch",
							channelId: "web",
							authorizationRevision: "authorization-dispatch",
							supportsSupplementaryInstruction: false,
						},
					};
				},
			},
		});
		const sandboxPolicy = {
			namespace: workloadTestPolicy.namespace,
			resourceConfigurationHash:
				workloadResourceConfigurationHashV1(workloadTestPolicy),
		};
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy,
			userDirectory: {
				async resolveUser(userId) {
					return {
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: [],
						authorizationRevision: "identity-1",
					};
				},
			},
		});
		try {
			const created = await api.createConversation({
				schemaVersion: 1,
				agentId: "agent-dispatch",
				idempotencyKey: "revision-create",
				requestId: "revision-request",
				traceId: "revision-trace",
			});
			if (created.outcome !== "accepted") throw new Error("Expected Session");
			const conversationId = created.result.conversationId;
			const request = {
				schemaVersion: 1 as const,
				itemId: `conversation:sandbox:${conversationId}:1`,
				workerId: "revision-worker",
				leaseDurationMs: 30_000,
			};
			const unchanged = async () => ({
				allocation:
					await client`select status, resource_fence, resource_policy from platform.session_sandbox_allocations where conversation_id = ${conversationId}`,
				outbox:
					await client`select status, attempt_count, delivery_fence from platform.outbox_items where id = ${request.itemId}`,
			});
			const before = await unchanged();
			// #3089：认领返回 null 时报告固定原因，用于观测首条消息卡在哪一步。
			const reasons: SessionSandboxClaimWaitReasonV1[] = [];
			const claimObserved = async () => {
				reasons.length = 0;
				// Each case explicitly advances the persisted wait window before
				// checking a different authority condition.
				await client`update platform.outbox_items set available_at = now() where id = ${request.itemId} and status in ('pending','retry_scheduled')`;
				return store.claimSandboxReconciliation(request, (reason) => {
					reasons.push(reason);
				});
			};
			for (const stale of [
				// Lifecycle source is behind or ahead of the current management lifecycle.
				{ verified: 7, deployment: 7, lifecycle: 3, management: 4 },
				{ verified: 7, deployment: 7, lifecycle: 4, management: 5 },
			]) {
				await setRevisions(stale);
				expect(await claimObserved()).toBeNull();
				expect(reasons).toEqual(["workload_not_ready"]);
				expect(await unchanged()).toEqual(before);
			}
			// A rollback re-promotes the earlier deployment (Workload revision 7)
			// under a later reconciliation counter; it is still the verified one.
			await setRevisions({
				verified: 12,
				deployment: 7,
				lifecycle: 4,
				management: 4,
			});
			// 配置已前进但 Workload 尚未按新配置验证完成：等待配置生效。
			await client`update platform.agents set current_configuration_revision = 5 where id = 'agent-dispatch'`;
			expect(await claimObserved()).toBeNull();
			expect(reasons).toEqual(["configuration_pending"]);
			expect(await unchanged()).toEqual(before);
			await client`update platform.agents set current_configuration_revision = 4 where id = 'agent-dispatch'`;
			// 已验证的执行容量对应另一份资源配置：等待容量证据与当前策略一致。
			const [workloadBefore] =
				await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
			await client`update platform.workload_reconciliations
				set state = jsonb_set(state, '{verified,executionCapacity,resourceConfigurationHash}', ${client.json("d".repeat(64))})
				where agent_id = 'agent-dispatch'`;
			expect(await claimObserved()).toBeNull();
			expect(reasons).toEqual(["capacity_mismatch"]);
			expect(await unchanged()).toEqual(before);
			await client`update platform.workload_reconciliations set state = ${client.json(workloadBefore?.state)} where agent_id = 'agent-dispatch'`;
			const claim = await claimObserved();
			if (!claim)
				throw new Error("Expected prepare claim after reconfiguration");
			expect(reasons).toEqual([]);
			expect(claim.purpose).toBe("prepare");
			expect(claim.policy.workloadRevision).toBe(7);
			expect(claim.resourceFence).toBe(1);
			// 租约仍由当前认领持有：重复认领只报告租约不可用。
			expect(await claimObserved()).toBeNull();
			expect(reasons).toEqual(["lease_ineligible"]);
			const resources = (
				[
					"Pod",
					"Service",
					"ServiceAccount",
					"PersistentVolumeClaim",
					"NetworkPolicy",
					"Secret",
				] as const
			).map((kind) => ({
				kind,
				namespace: workloadTestPolicy.namespace,
				name: claim.sandbox.resourceName,
				uid: `uid-${kind}`,
				resourceVersion: "1",
			}));
			await expect(
				store.recordSandboxObservation({
					claim,
					observation: { status: "ready", resources },
				}),
			).resolves.toBe("committed");
			const read = () =>
				client.begin((tx) =>
					readSessionSandboxRuntimeState(tx, claim.sandbox, sandboxPolicy),
				);
			await expect(read()).resolves.toMatchObject({
				status: "ready",
				policy: { workloadRevision: 7 },
			});
			// The persisted binding still fails closed for a different verified
			// deployment or a stale lifecycle.
			await setRevisions({
				verified: 13,
				deployment: 9,
				lifecycle: 4,
				management: 4,
			});
			await expect(read()).resolves.toBeNull();
			await setRevisions({
				verified: 12,
				deployment: 7,
				lifecycle: 4,
				management: 5,
			});
			await expect(read()).resolves.toBeNull();
		} finally {
			await Promise.allSettled([store.close(), transaction.close()]);
		}
	});

	it.each([
		{ runtime: false, reasons: [] },
		{ runtime: true, reasons: ["configuration_pending"] },
	] as const)(
		"prepares a new Session at once after a configuration revision unless it changes Runtime inputs (runtime: $runtime, ADR-0028)",
		async ({ runtime, reasons: expectedReasons }) => {
			await seedCapacityAgent("agent-dispatch", 8, "custom");
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-dispatch', 'actor-dispatch', now()), ('agent-dispatch', 'owner-a', now())`;
			await reviseConfiguration("agent-dispatch", { runtime });
			const transaction = new PostgresConversationExecutionTransactionV1({
				databaseUrl,
			});
			const api = createConversationExecutionUseCaseV1({
				transaction,
				authorization: {
					async authorize() {
						return {
							outcome: "allowed",
							authority: {
								schemaVersion: 1,
								actorId: "actor-dispatch",
								agentId: "agent-dispatch",
								channelId: "web",
								authorizationRevision: "authorization-dispatch",
								supportsSupplementaryInstruction: false,
							},
						};
					},
				},
			});
			const sandboxPolicy = {
				namespace: workloadTestPolicy.namespace,
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(workloadTestPolicy),
			};
			const store = new PostgresConversationDispatchStoreV1({
				databaseUrl,
				sandboxPolicy,
				userDirectory: {
					async resolveUser(userId) {
						return {
							schemaVersion: 1,
							userId,
							accountStatus: "active",
							organizationIds: [],
							authorizationRevision: "identity-1",
						};
					},
				},
			});
			try {
				const created = await api.createConversation({
					schemaVersion: 1,
					agentId: "agent-dispatch",
					idempotencyKey: "channel-revision-create",
					requestId: "channel-revision-request",
					traceId: "channel-revision-trace",
				});
				if (created.outcome !== "accepted") throw new Error("Expected Session");
				const itemId = `conversation:sandbox:${created.result.conversationId}:1`;
				await waitForAvailableItem(itemId);
				const reasons: SessionSandboxClaimWaitReasonV1[] = [];
				const claim = await store.claimSandboxReconciliation(
					{
						schemaVersion: 1,
						itemId,
						workerId: "channel-revision-worker",
						leaseDurationMs: 30_000,
					},
					(reason) => {
						reasons.push(reason);
					},
				);
				expect(reasons).toEqual(expectedReasons);
				if (runtime) {
					expect(claim).toBeNull();
					return;
				}
				// The Sandbox policy records the Runtime revision the Workload verified.
				expect(claim).toMatchObject({
					purpose: "prepare",
					policy: { configurationRevision: 4, workloadRevision: 4 },
				});
			} finally {
				await Promise.allSettled([store.close(), transaction.close()]);
			}
		},
	);

	it("prepares a new Session without an Execution and commits observations only under the current lease and authority", async () => {
		const verifiedState = await seedCapacityAgent(
			"agent-dispatch",
			8,
			"custom",
		);
		await client`insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
			values ('agent-dispatch', 4, 'resource-test-source', now(), ${client.json(verifiedState.verified.configuration)})`;
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-dispatch', 'actor-dispatch', now()), ('agent-dispatch', 'owner-a', now())`;
		const transaction = new PostgresConversationExecutionTransactionV1({
			databaseUrl,
		});
		const api = createConversationExecutionUseCaseV1({
			transaction,
			authorization: {
				async authorize() {
					return {
						outcome: "allowed",
						authority: {
							schemaVersion: 1,
							actorId: "actor-dispatch",
							agentId: "agent-dispatch",
							channelId: "web",
							authorizationRevision: "authorization-dispatch",
							supportsSupplementaryInstruction: false,
						},
					};
				},
			},
		});
		let expireDuringAuthorization = false;
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: {
				namespace: workloadTestPolicy.namespace,
				resourceConfigurationHash:
					workloadResourceConfigurationHashV1(workloadTestPolicy),
			},
			userDirectory: {
				async resolveUser(userId) {
					if (expireDuringAuthorization) {
						// A real directory lookup can outlive the locked outbox lease.
						await client`select pg_sleep(greatest(0, extract(epoch from (lease_expires_at - clock_timestamp()))) + 0.02)
							from platform.outbox_items where lease_owner = 'resource-worker' and status = 'processing'`;
					}

					return {
						schemaVersion: 1,
						userId,
						accountStatus: "active",
						organizationIds: [],
						authorizationRevision: "identity-1",
					};
				},
			},
		});
		try {
			const created = await api.createConversation({
				schemaVersion: 1,
				agentId: "agent-dispatch",
				idempotencyKey: "resource-create",
				requestId: "resource-request",
				traceId: "resource-trace",
			});
			if (created.outcome !== "accepted") throw new Error("Expected Session");
			const itemId = `conversation:sandbox:${created.result.conversationId}:1`;
			await waitForAvailableItem(itemId);
			expect(await store.findDispatchable({ limit: 10 })).toEqual([
				{ itemId, operation: "conversation.sandbox.reconcile.v1" },
			]);
			// The verified projection is passed through unchanged (#1466); the
			// Worker, not the Store, decides it must be keyless V4.
			const verifiedProjection = { schemaVersion: 4, marker: "verified" };
			await client`update platform.workload_reconciliations
				set state = jsonb_set(state, '{verified,modelProjection}', ${client.json(verifiedProjection)})
				where agent_id = 'agent-dispatch'`;
			const request = {
				schemaVersion: 1 as const,
				itemId,
				workerId: "resource-worker",
				leaseDurationMs: 30_000,
			};
			const claim = await store.claimSandboxReconciliation(request);
			if (!claim?.deployment)
				throw new Error("Expected prepare resource claim");
			expect(claim.execution).toBeNull();
			expect(claim.deployment).toEqual(verifiedState.verified.deployment);
			expect(claim.modelProjection).toEqual(verifiedProjection);
			expect(
				await client`select payload->'modelProjection' as projection from platform.outbox_items where id = ${itemId}`,
			).toEqual([{ projection: verifiedProjection }]);
			expect(claim).not.toHaveProperty("executionDeliveryFence");
			expect(claim.resourceFence).toBe(1);
			expect(
				await client`select count(*)::int as count from platform.conversation_executions`,
			).toEqual([{ count: 0 }]);
			await expect(
				store.prepareSandboxReconciliation({
					claim: { ...claim, leaseOwner: "other-worker" },
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(false);
			const mismatchedClaims = [
				{
					...claim,
					deployment: {
						...claim.deployment,
						env: { ...claim.deployment.env, FORGED: "untrusted" },
					},
				},
				{
					...claim,
					deployment: {
						...claim.deployment,
						service: { ...claim.deployment.service, port: 54321 },
					},
				},
				{
					...claim,
					modelProjection: { ...verifiedProjection, marker: "forged" },
				},
				{ ...claim, modelProjection: null },
				{ ...claim, deliveryFence: claim.deliveryFence + 1 },
				{ ...claim, resourceFence: claim.resourceFence + 1 },
				{ ...claim, resourceStatus: "unknown" as const },
				{
					...claim,
					previousObservation: { status: "observed" as const, resources: [] },
				},
				{ ...claim, desiredState: "stopped" as const },
				{
					...claim,
					policy: {
						...claim.policy,
						configurationRevision: claim.policy.configurationRevision + 1,
					},
				},
				{
					...claim,
					sandbox: { ...claim.sandbox, sessionId: "another-session" },
				},
				{ ...claim, sandbox: { ...claim.sandbox, agentId: "another-agent" } },
				{ ...claim, sandbox: { ...claim.sandbox, channelId: "wecom" } },
				{
					...claim,
					sandbox: {
						...claim.sandbox,
						generation: claim.sandbox.generation + 1,
					},
				},
				{
					...claim,
					sandbox: {
						...claim.sandbox,
						principal: {
							kind: "application" as const,
							id: claim.sandbox.principal.id,
						},
					},
				},
			];
			const unchanged =
				await client`select status, resource_fence, resource_policy, resource_observation from platform.session_sandbox_allocations`;
			for (const mismatched of mismatchedClaims) {
				await expect(
					store.prepareSandboxReconciliation({
						claim: mismatched,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(false);
				await expect(
					store.recordSandboxObservation({
						claim: mismatched,
						observation: { status: "unknown", resources: [] },
					}),
				).resolves.toBe("stale");
			}
			expect(
				await client`select status, resource_fence, resource_policy, resource_observation from platform.session_sandbox_allocations`,
			).toEqual(unchanged);

			await expect(
				store.prepareSandboxReconciliation({ claim, leaseDurationMs: 30_000 }),
			).resolves.toBe(true);
			await expect(
				store.recordSandboxObservation({
					claim,
					observation: { status: "ready", resources: [] },
				}),
			).rejects.toThrow();
			await expect(
				store.recordSandboxObservation({
					claim,
					observation: { status: "unknown", resources: [] },
				}),
			).resolves.toBe("unknown");
			await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
			const retry = await store.claimSandboxReconciliation(request);
			if (!retry) throw new Error("Expected original allocation retry");
			expect(retry.resourceFence).toBe(claim.resourceFence);
			expect(retry.deliveryFence).toBe(claim.deliveryFence + 1);
			expect(retry.sandbox).toEqual(claim.sandbox);
			const resources = (
				[
					"Pod",
					"Service",
					"ServiceAccount",
					"PersistentVolumeClaim",
					"NetworkPolicy",
					"Secret",
				] as const
			).map((kind) => ({
				kind,
				namespace: workloadTestPolicy.namespace,
				name: claim.sandbox.resourceName,
				uid: `uid-${kind}`,
				resourceVersion: "1",
			}));
			await expect(
				store.recordSandboxObservation({
					claim,
					observation: { status: "ready", resources },
				}),
			).resolves.toBe("stale");
			await client`delete from platform.agent_owners where agent_id = 'agent-dispatch' and owner_id = 'actor-dispatch'`;
			await expect(
				store.recordSandboxObservation({
					claim: retry,
					observation: { status: "ready", resources },
				}),
			).resolves.toBe("stale");
			expect(
				await client`select status, resource_fence::int as fence from platform.session_sandbox_allocations`,
			).toEqual([{ status: "unknown", fence: 1 }]);
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
				values ('agent-dispatch', 'actor-dispatch', now())`;
			await expect(
				store.recordSandboxObservation({
					claim: retry,
					observation: { status: "ready", resources },
				}),
			).resolves.toBe("committed");
			expect(
				await client`select status, resource_fence::int as fence,
				jsonb_array_length(resource_observation->'resources') as identities from platform.session_sandbox_allocations`,
			).toEqual([{ status: "ready", fence: 1, identities: 6 }]);
			expect(
				await client`select status from platform.outbox_items where id = ${itemId}`,
			).toEqual([{ status: "succeeded" }]);
			const message = await api.accept({
				schemaVersion: 1,
				command: "message",
				conversationId: created.result.conversationId,
				text: "bounded ready Session consumer",
				idempotencyKey: "resource-business",
				requestId: "resource-business",
				traceId: "resource-trace",
			});
			if (message.outcome !== "accepted")
				throw new Error("Expected ready Session admission");
			await waitForAvailableItem(
				`conversation:turn:${message.result.executionId}`,
			);
			const business = await store.claim({
				schemaVersion: 1,
				itemId: `conversation:turn:${message.result.executionId}`,
				workerId: "business-worker",
				leaseDurationMs: 30_000,
			});
			if (business.outcome !== "claimed")
				throw new Error("Expected business claim");
			expect(
				(await store.readRuntimeState({ claim: business.claim }))
					?.sandboxResource,
			).toEqual({
				sandbox: retry.sandbox,
				resourceFence: retry.resourceFence,
				desiredState: "running",
				status: "ready",
				policy: retry.policy,
				observation: { status: "ready", resources },
			});
			expect(
				await store.readRuntimeState({
					claim: { ...business.claim, leaseOwner: "other-worker" },
				}),
			).toBeNull();

			const writeResourcePolicy = async (policy: typeof retry.policy) => {
				const [written] =
					await client`update platform.session_sandbox_allocations
					set resource_policy = ${JSON.stringify(policy)}::text::jsonb
					where conversation_id = ${created.result.conversationId}
					returning resource_policy`;
				expect(written?.resource_policy).toEqual(policy);
			};
			for (const field of [
				"configurationRevision",
				"workloadRevision",
				"managementFence",
				"imageDigest",
			] as const) {
				await writeResourcePolicy({
					...retry.policy,
					[field]:
						field === "imageDigest"
							? "sha256:stale"
							: Number(retry.policy[field]) + 1,
				});
				expect(
					(await store.readRuntimeState({ claim: business.claim }))
						?.sandboxResource,
				).toBeNull();
			}
			await writeResourcePolicy(retry.policy);

			// Simulate the original reconciliation being requested again; no new allocation.
			await client`update platform.outbox_items set status = 'pending', available_at = now() where id = ${itemId}`;
			const recheck = await store.claimSandboxReconciliation(request);
			if (!recheck) throw new Error("Expected resource recheck");
			await expect(
				store.recordSandboxObservation({
					claim: recheck,
					observation: {
						status: "ready",
						resources: resources.map((resource) =>
							resource.kind === "Pod"
								? { ...resource, uid: "unverified-replacement" }
								: resource,
						),
					},
				}),
			).resolves.toBe("unknown");
			expect(
				await client`select status, resource_fence::int as fence, resource_observation->'resources' as resources from platform.session_sandbox_allocations`,
			).toEqual([{ status: "unknown", fence: 1, resources }]);
			expect(
				(await store.readRuntimeState({ claim: business.claim }))
					?.sandboxResource,
			).toMatchObject({
				status: "unknown",
				resourceFence: recheck.resourceFence,
				observation: { resources },
			});
			await client`update platform.session_sandbox_allocations set resource_policy = jsonb_set(resource_policy, '{resourceConfigurationHash}', '"changed-policy"') where conversation_id = ${created.result.conversationId}`;
			expect(
				(await store.readRuntimeState({ claim: business.claim }))
					?.sandboxResource,
			).toBeNull();
			await writeResourcePolicy(recheck.policy);

			for (const operation of ["prepare", "record"] as const) {
				await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
				const expiring = await store.claimSandboxReconciliation(request);
				if (!expiring) throw new Error("Expected current resource lease");
				await client`update platform.outbox_items set lease_expires_at = clock_timestamp() + interval '250 milliseconds' where id = ${itemId}`;
				const before =
					await client`select status, resource_fence, resource_observation from platform.session_sandbox_allocations`;
				const audits =
					await client`select count(*)::int as count from platform.conversation_audit_events`;
				expireDuringAuthorization = true;
				if (operation === "prepare") {
					await expect(
						store.prepareSandboxReconciliation({
							claim: expiring,
							leaseDurationMs: 30_000,
						}),
					).resolves.toBe(false);
				} else {
					await expect(
						store.recordSandboxObservation({
							claim: expiring,
							observation: { status: "ready", resources },
						}),
					).resolves.toBe("stale");
				}
				expireDuringAuthorization = false;
				expect(
					await client`select status, resource_fence, resource_observation from platform.session_sandbox_allocations`,
				).toEqual(before);
				expect(
					await client`select count(*)::int as count from platform.conversation_audit_events`,
				).toEqual(audits);
				expect(
					await client`select status, lease_expires_at <= clock_timestamp() as expired from platform.outbox_items where id = ${itemId}`,
				).toEqual([{ status: "processing", expired: true }]);
			}
			// Preserve the original signed control route after management closes
			// business readiness, even when current deployment facts are replaced.
			const managementStore = new PostgresAgentManagementTransactionV1({
				databaseUrl,
			});
			try {
				const [managementRow] =
					await client`select management_revision from platform.agent_applications where agent_id = 'agent-dispatch'`;
				expect(
					await createAgentManagementV1(
						managementStore,
					).executeManagementCommand(
						{
							schemaVersion: 1,
							command: "stop_agent",
							agentId: "agent-dispatch",
							expectedRevision: Number(managementRow!.management_revision),
							idempotencyKey: "control-source-stop",
							requestId: "control-source-stop",
							traceId: "control-source-stop",
						},
						{
							schemaVersion: 1,
							userId: "actor-dispatch",
							accountStatus: "active",
							organizationIds: [],
							isAdministrator: false,
						},
					),
				).toMatchObject({ outcome: "accepted" });
			} finally {
				await managementStore.close();
			}
			const [intent] =
				await client`select payload from platform.outbox_items where id = ${itemId}`;
			expect(intent!.payload.lifecycle.source.deployment).toEqual(
				claim.deployment,
			);
			await client`update platform.workload_reconciliations set state = jsonb_set(state, '{verified}', 'null'::jsonb) where agent_id = 'agent-dispatch'`;
			const sourceState = (
				await store.readRuntimeState({ claim: business.claim })
			)?.sandboxResource;
			expect(sourceState).toMatchObject({
				status: "unknown",
				desiredState: "stopped",
				resourceFence: 2,
				controlSource: {
					sandbox: claim.sandbox,
					resourceFence: 1,
					policy: claim.policy,
					deployment: claim.deployment,
					observation: { resources },
				},
			});
			expect(
				await store.readRuntimeState({
					claim: {
						...business.claim,
						deliveryFence: business.claim.deliveryFence + 1,
					},
				}),
			).toBeNull();
			for (const [path, value] of [
				["{lifecycle,source,deployment}", "null"],
				["{lifecycle,source,deployment,agentId}", '"other-agent"'],
				["{lifecycle,source,deployment,configRevision}", "999"],
				["{lifecycle,source,resourceFence}", "2"],
				["{lifecycle,source,sandbox,generation}", "2"],
				["{lifecycle,source,sandbox,principal,id}", '"other-user"'],
				["{lifecycle,source,observation,resources,0,uid}", '"foreign-uid"'],
				["{lifecycle,preparation}", '{"generation":1,"resourceFence":2}'],
				["{lifecycle,stopReceipt}", '{"schemaVersion":1}'],
			] as const) {
				await client`update platform.outbox_items set payload = jsonb_set(${client.json(intent!.payload)}::jsonb, ${path}::text[], ${value}::jsonb) where id = ${itemId}`;
				expect(
					(await store.readRuntimeState({ claim: business.claim }))
						?.sandboxResource,
				).toBeNull();
			}
			await client`update platform.outbox_items set payload = ${client.json(intent!.payload)} where id = ${itemId}`;
			expect(
				(await store.readRuntimeState({ claim: business.claim }))
					?.sandboxResource,
			).toEqual(sourceState);
		} finally {
			await transaction.close();
			await store.close();
		}
	});

	it.each([
		"allocated",
		"applying",
		"observed",
		"unknown",
		"stopped",
		"unavailable",
	])(
		"keeps business work unclaimed while its own Sandbox is %s",
		async (status) => {
			const work = await seed();
			await client`update platform.session_sandbox_allocations set status = ${status} where conversation_id = ${work.conversationId}`;
			const before = await dispatchState(work);
			const result = await claim(work.itemId);
			try {
				expect(result.decision).toEqual({ outcome: "busy" });
				expect(await dispatchState(work)).toEqual(before);
			} finally {
				await result.store.close();
			}
		},
	);

	// #3374：初始 Turn 输入只包含源消息与合并窗口内并入的消息；补充指令有自己的 outbox，不进入。
	it("builds the initial Turn input from merged Messages but never from supplements", async () => {
		const work = await seed();
		await seedSupplement(work);
		await client`
			insert into platform.conversation_messages
				(message_id, conversation_id, actor_id, role, text, execution_id,
				 status, created_at, updated_at)
			values (${`merged-${work.messageId}`}, ${work.conversationId}, 'actor-dispatch', 'user',
				'merged follow-up', ${work.executionId}, 'submitted',
				now() + interval '1 second', now() + interval '1 second')
		`;
		const result = await claim(work.itemId);
		try {
			expect(result.decision).toMatchObject({
				outcome: "claimed",
				claim: {
					input: {
						text: "bounded dispatch fixture\n\nmerged follow-up",
						attachments: [],
					},
				},
			});
		} finally {
			await result.store.close();
		}
	});

	it("reads Sandbox readiness after acquiring the Conversation lock", async () => {
		const work = await seed();
		const store = open();
		const blocker = postgres(databaseUrl, { max: 1 });
		let pending: ReturnType<typeof store.claim> | undefined;
		try {
			await blocker.begin(async (transaction) => {
				const [owner] = await transaction<
					{ pid: number }[]
				>`select pg_backend_pid() as pid`;
				if (!owner) throw new Error("Expected blocker process");
				await transaction`select id from platform.conversations where id = ${work.conversationId} for update`;
				pending = store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "waiting-worker",
					leaseDurationMs: 30_000,
				});
				await expect
					.poll(async () => {
						const [row] = await client<{ blocked: boolean }[]>`select exists (
						select 1 from pg_stat_activity where datname = current_database()
						and ${owner.pid} = any(pg_blocking_pids(pid))) as blocked`;
						return row?.blocked;
					})
					.toBe(true);
				await transaction`update platform.session_sandbox_allocations set status = 'unknown' where conversation_id = ${work.conversationId}`;
			});
			expect(await pending).toEqual({ outcome: "busy" });
			expect(await dispatchState(work)).toMatchObject({
				status: "pending",
				outbox_fence: 0,
				execution_fence: 0,
			});
		} finally {
			await blocker.end();
			await pending;
			await store.close();
		}
	});

	it("still claims an existing stop while its Sandbox is unknown", async () => {
		const work = await seed("conversation.turn.stop.v1", {
			executionStatus: "processing",
			executionFence: 1,
		});
		await client`update platform.session_sandbox_allocations set status = 'unknown' where conversation_id = ${work.conversationId}`;
		const result = await claim(work.itemId);
		try {
			expect(result.decision.outcome).toBe("claimed");
		} finally {
			await result.store.close();
		}
	});

	it("rechecks Sandbox readiness before Runtime preparation without changing occupancy", async () => {
		const work = await seed();
		const result = await claim(work.itemId);
		try {
			if (result.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			await client`update platform.session_sandbox_allocations set status = 'unknown' where conversation_id = ${work.conversationId}`;
			const before = await dispatchState(work);
			await expect(
				result.store.prepareRuntimeDispatch({
					claim: result.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe("capacity_wait");
			expect(await dispatchState(work)).toEqual(before);
		} finally {
			await result.store.close();
		}
	});

	it.each([
		"configurationRevision",
		"workloadRevision",
		"imageDigest",
		"resourceConfigurationHash",
	] as const)(
		"keeps a Turn waiting without occupancy when its Sandbox %s is stale (#1522)",
		async (field) => {
			await seedCapacityAgent("agent-dispatch", 1);
			const stale = await seed();
			const current = await seed();
			const [allocation] = await client<
				{ resource_policy: Record<string, string | number> }[]
			>`select resource_policy from platform.session_sandbox_allocations where conversation_id = ${stale.conversationId}`;
			const policy = allocation?.resource_policy;
			if (!policy) throw new Error("Expected a prepared Sandbox policy");
			await client`update platform.session_sandbox_allocations set resource_policy = ${client.json(
				{
					...policy,
					[field]:
						typeof policy[field] === "number"
							? Number(policy[field]) - 1
							: `sha256:${"e".repeat(64)}`,
				},
			)} where conversation_id = ${stale.conversationId}`;
			const staleClaim = await claim(stale.itemId);
			const currentClaim = await claim(current.itemId, "worker-2");
			try {
				if (
					staleClaim.decision.outcome !== "claimed" ||
					currentClaim.decision.outcome !== "claimed"
				)
					throw new Error("Expected claims");
				const before = await dispatchState(stale);
				await expect(
					staleClaim.store.prepareRuntimeDispatch({
						claim: staleClaim.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe("sandbox_wait");
				expect(await dispatchState(stale)).toEqual(before);
				// The stale Session holds no capacity, so the only slot stays free.
				await expect(
					currentClaim.store.prepareRuntimeDispatch({
						claim: currentClaim.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(true);
				expect(await dispatchState(current)).toMatchObject({
					execution_status: "unknown",
				});
			} finally {
				await Promise.all([
					staleClaim.store.close(),
					currentClaim.store.close(),
				]);
			}
		},
	);

	it("does not release a Turn whose lease belongs to another Worker when a Stop is accepted (#2534)", async () => {
		const work = await seed();
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await seedStop(work);
			await client`
				update platform.outbox_items set lease_owner = 'worker-other'
				where id = ${work.itemId}
			`;
			await expect(
				store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(false);
			const [item] = await client<
				{ status: string; lease_owner: string | null }[]
			>`select status, lease_owner from platform.outbox_items where id = ${work.itemId}`;
			expect(item).toEqual({
				status: "processing",
				lease_owner: "worker-other",
			});
		} finally {
			await store.close();
		}
	});

	it("returns a provably unsent Turn to its waiting position and frees its capacity (#1522)", async () => {
		await seedCapacityAgent("agent-dispatch", 1);
		const first = await seed();
		const second = await seed();
		const firstClaim = await claim(first.itemId);
		const secondClaim = await claim(second.itemId, "worker-2");
		try {
			if (
				firstClaim.decision.outcome !== "claimed" ||
				secondClaim.decision.outcome !== "claimed"
			)
				throw new Error("Expected claims");
			const original = firstClaim.decision.claim;
			expect(
				await firstClaim.store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const [pinned] = await client<
				{ runtime_submit_protocol: string; original_operation_digest: string }[]
			>`select runtime_submit_protocol, original_operation_digest from platform.conversation_executions where execution_id = ${first.executionId}`;
			await expect(
				secondClaim.store.prepareRuntimeDispatch({
					claim: secondClaim.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe("capacity_wait");
			await expect(
				firstClaim.store.releaseUnsentDispatch({
					claim: original,
					retryDelayMs: 0,
					errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
				}),
			).resolves.toBe(true);
			expect(await dispatchState(first)).toMatchObject({
				status: "retry_scheduled",
				execution_status: "submitted",
			});
			// The original operation pin stays authoritative for the next attempt.
			expect(
				await client`select runtime_submit_protocol, original_operation_digest from platform.conversation_executions where execution_id = ${first.executionId}`,
			).toEqual([pinned]);
			await expect(
				secondClaim.store.prepareRuntimeDispatch({
					claim: secondClaim.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(true);
			// Once released, the same claim cannot release or reserve again.
			const after = await dispatchState(first);
			await expect(
				firstClaim.store.releaseUnsentDispatch({
					claim: original,
					retryDelayMs: 0,
					errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
				}),
			).resolves.toBe(false);
			expect(await dispatchState(first)).toEqual(after);
		} finally {
			await Promise.all([firstClaim.store.close(), secondClaim.store.close()]);
		}
	});

	it("releases a provably unsent Turn even when a Stop was accepted after the claim (#2534)", async () => {
		const work = await seed();
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(decision.claim.stopPending).toBe(false);
			await expect(
				store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(true);
			// 请求还没发出去时 stop 被受理：认领的 stop 视图过期，但「没有发送」这个事实不变。
			await seedStop(work);
			await expect(
				store.releaseUnsentDispatch({
					claim: decision.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_ROUTE_STALE",
				}),
			).resolves.toBe(true);
			expect(await dispatchState(work)).toMatchObject({
				status: "retry_scheduled",
				execution_status: "submitted",
			});
			// 下一次认领看到 stop，直接终结未投递的 Turn，不用等租约到期。
			const next = await claim(work.itemId, "worker-2");
			try {
				expect(next.decision).toEqual({ outcome: "succeeded" });
				expect((await dispatchState(work))?.execution_status).toBe("cancelled");
			} finally {
				await next.store.close();
			}
		} finally {
			await store.close();
		}
	});

	it.each(["not-prepared", "fence-moved", "foreign-lease"] as const)(
		"refuses to release an unsent Turn when the claim is no longer current (%s) (#1522)",
		async (mode) => {
			const work = await seed();
			const claimed = await claim(work.itemId);
			try {
				if (claimed.decision.outcome !== "claimed")
					throw new Error("Expected claim");
				const original = claimed.decision.claim;
				if (mode !== "not-prepared")
					expect(
						await claimed.store.prepareRuntimeDispatch({
							claim: original,
							leaseDurationMs: 30_000,
						}),
					).toBe(true);
				if (mode === "fence-moved")
					await client`update platform.conversation_executions set delivery_fence = delivery_fence + 1 where execution_id = ${work.executionId}`;
				const before = await dispatchState(work);
				await expect(
					claimed.store.releaseUnsentDispatch({
						claim:
							mode === "foreign-lease"
								? { ...original, leaseOwner: "worker-other" }
								: original,
						retryDelayMs: 0,
						errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
					}),
				).resolves.toBe(false);
				expect(await dispatchState(work)).toEqual(before);
			} finally {
				await claimed.store.close();
			}
		},
	);

	it("rejects releasing a processing Turn that was claimed for recovery (#1522)", async () => {
		const work = await seed();
		const claimed = await claim(work.itemId);
		try {
			if (claimed.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			const before = await dispatchState(work);
			for (const executionStatus of ["processing"] as const)
				await expect(
					claimed.store.releaseUnsentDispatch({
						claim: { ...claimed.decision.claim, executionStatus },
						retryDelayMs: 0,
						errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
					}),
				).rejects.toThrow("Conversation dispatch release is invalid");
			expect(await dispatchState(work)).toEqual(before);
		} finally {
			await claimed.store.close();
		}
	});

	it("releases an unknown Turn after recovery proves the submit was never found", async () => {
		const work = await seed();
		const claimed = await claim(work.itemId);
		try {
			if (claimed.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			const original = claimed.decision.claim;
			expect(
				await claimed.store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const prepared = {
				...original,
				executionStatus: "unknown" as const,
			};
			expect(
				await claimed.store.releaseUnsentDispatch({
					claim: prepared,
					retryDelayMs: 0,
					errorCode: "RUNTIME_ACCEPTANCE_NOT_SENT",
				}),
			).toBe(true);
			const restored = await dispatchState(work);
			expect(restored?.execution_status).toBe("submitted");
		} finally {
			await claimed.store.close();
		}
	});

	it("rejects a persisted Sandbox swap after claim without releasing either Session", async () => {
		const first = await seed();
		const other = await seed();
		const claimed = await claim(first.itemId);
		try {
			if (claimed.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			const original = claimed.decision.claim;
			expect(original.sandbox?.sessionId).toBe(first.conversationId);
			const [otherBinding] =
				await client`select sandbox_id from platform.session_sandbox_allocations
				where conversation_id = ${other.conversationId}`;
			expect(otherBinding?.sandbox_id).not.toBe(original.sandbox?.sandboxId);
			await client`update platform.conversation_executions set sandbox_id = ${otherBinding?.sandbox_id}
				where execution_id = ${first.executionId}`;
			const before = await dispatchState(first);
			await expect(
				claimed.store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(false);
			expect(await dispatchState(first)).toEqual(before);
			expect(
				await client`select count(*)::int as count from platform.session_sandbox_allocations`,
			).toEqual([{ count: 2 }]);
			expect(await dispatchState(other)).toMatchObject({
				status: "pending",
				execution_status: "submitted",
				execution_fence: 0,
			});
		} finally {
			await claimed.store.close();
		}
	});

	it("reserves verified capacity for an accepted custom Agent message without Platform model selection", async () => {
		const agentId = "custom-dispatch";
		const state = await seedCapacityAgent(agentId, 1, "custom");
		await client`insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
			values (${agentId}, 4, 'custom-dispatch-source', now(), ${client.json(state.verified.configuration)})`;
		const transaction = new PostgresConversationExecutionTransactionV1({
			databaseUrl,
		});
		const store = open();
		const api = createConversationExecutionUseCaseV1({
			transaction,
			authorization: {
				async authorize() {
					return {
						outcome: "allowed",
						authority: {
							schemaVersion: 1,
							actorId: "actor-dispatch",
							agentId,
							channelId: "web",
							authorizationRevision: "authorization-dispatch",
							supportsSupplementaryInstruction: true,
						},
					};
				},
			},
		});
		try {
			const created = await api.createConversation({
				schemaVersion: 1,
				agentId,
				idempotencyKey: "custom-create",
				requestId: "custom-create",
				traceId: "custom-trace",
			});
			if (created.outcome !== "accepted")
				throw new Error("Expected custom Conversation");
			await markSessionSandboxReadyFixture(
				client,
				created.result.conversationId,
			);
			const accepted = await api.accept({
				schemaVersion: 1,
				command: "message",
				conversationId: created.result.conversationId,
				text: "bounded custom dispatch fixture",
				idempotencyKey: "custom-message",
				requestId: "custom-message",
				traceId: "custom-trace",
			});
			if (accepted.outcome !== "accepted")
				throw new Error("Expected custom message acceptance");
			await waitForAvailableItem(
				`conversation:turn:${accepted.result.executionId}`,
			);
			const [work] = await store.findDispatchable({ limit: 1 });
			if (!work) throw new Error("Expected accepted message outbox");
			const decision = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "custom-worker",
				leaseDurationMs: 30_000,
			});
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(decision.claim).toMatchObject({
				executionId: accepted.result.executionId,
				modelConfigurationRevision: null,
				modelOptionId: null,
				reasoningLevel: null,
			});
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await store.readRuntimeState({ claim: decision.claim }),
			).toMatchObject({
				executionStatus: "unknown",
			});
		} finally {
			await Promise.all([transaction.close(), store.close()]);
		}
	});

	it("calls the Runtime port for only one of two concurrently discovered Conversations at capacity one", async () => {
		await seedCapacityAgent("agent-dispatch", 1);
		const works = await Promise.all([seed(), seed()]);
		const stores = [open(), open()];
		// This counter verifies Core/Store admission; native capacity is a separate
		// deployment load/conformance result, never inferred from this fixture.
		const runtimeHost = new FakeConversationRuntimeHostV1();
		try {
			const outcomes = await Promise.all(
				stores.map((store, index) => {
					const work = works[index];
					if (!work) throw new Error("Missing fixture");
					return createConversationDispatchUseCaseV1(
						{
							store,
							runtimeHost,
							authorization: {
								async authorize({ claim }) {
									return {
										outcome: "allowed",
										authority: {
											schemaVersion: 1,
											agentId: claim.agentId,
											actorId: claim.actorId,
											channelId: claim.channelId,
											conversationId: claim.conversationId,
											executionId: claim.executionId,
											turnId: claim.turnId,
											sessionGeneration: claim.sessionGeneration,
											authorizationRevision: claim.authorizationRevision,
											runtimeGrant: "synthetic-grant",
										},
									};
								},
							},
							events: {
								async persist() {
									throw new Error("The fixture has no runtime events");
								},
							},
						},
						{ retryDelayMs: 0 },
					).dispatch({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: `capacity-worker-${index}`,
					});
				}),
			);
			expect(outcomes).toHaveLength(2);
			expect(runtimeHost.sideEffectCount()).toBe(1);
			const states = await Promise.all(works.map(dispatchState));
			expect(states.map((state) => state?.execution_status).sort()).toEqual([
				"submitted",
				"unknown",
			]);
		} finally {
			await Promise.all(stores.map((store) => store.close()));
		}
	});

	describe("Runtime session blocked by an unconfirmed Turn (ADR-0029)", () => {
		const blockedTransition = {
			executionStatus: "failed",
			conversationStatus: "unavailable",
		} as const;

		async function conversationState(conversationId: string) {
			const [row] = await client<
				{
					status: string;
					session_generation: number;
					allocation_generation: number;
					allocation_status: string;
					tombstones: number;
				}[]
			>`
				select c.status, c.session_generation::int,
					a.session_generation::int as allocation_generation,
					a.status as allocation_status,
					(select count(*)::int from platform.conversation_generation_tombstones t
						where t.conversation_id = c.id) as tombstones
				from platform.conversations c
				join platform.session_sandbox_allocations a on a.conversation_id = c.id
				where c.id = ${conversationId}
			`;
			return row;
		}

		async function expectBlockedOutcome(
			work: Awaited<ReturnType<typeof seed>>,
			sibling: Awaited<ReturnType<typeof seed>>,
			before: Awaited<ReturnType<typeof conversationState>>,
			siblingBefore: Awaited<ReturnType<typeof conversationState>>,
		) {
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "failed",
			});
			// 会话不可用，但不提升代次、不写 tombstone、不改动 Sandbox 绑定。
			expect(await conversationState(work.conversationId)).toEqual({
				...before,
				status: "unavailable",
				session_generation: 1,
				tombstones: 0,
			});
			const events = await client`
				select event_type, event_payload, source, runtime_cursor
				from platform.conversation_events
				where execution_id = ${work.executionId}
			`;
			expect(events).toEqual([
				{
					event_type: "execution.status",
					event_payload: { type: "execution.status", status: "failed" },
					source: "platform",
					runtime_cursor: null,
				},
			]);
			const [attempt] = await client`
				select payload->>'errorCode' as error_code from platform.persisted_events
				where stream_id = ${`outbox:${work.itemId}`} and event_type = 'outbox.failed'
			`;
			expect(attempt?.error_code).toBe("RUNTIME_SESSION_BLOCKED");
			// 同 Agent 的其他 Conversation 不受影响。
			expect(await conversationState(sibling.conversationId)).toEqual(
				siblingBefore,
			);
			expect(await dispatchState(sibling)).toMatchObject({
				status: "pending",
				execution_status: "submitted",
			});
		}

		it("fails the Execution and marks only its Conversation unavailable in one finish", async () => {
			const work = await seed();
			const sibling = await seed();
			const before = await conversationState(work.conversationId);
			const siblingBefore = await conversationState(sibling.conversationId);
			const { store, decision } = await claim(work.itemId, "blocked-worker");
			try {
				if (decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${decision.outcome}`);
				const owned = decision.claim;
				expect(
					await store.prepareRuntimeDispatch({
						claim: owned,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(
					await store.finish({
						claim: owned,
						status: "failed",
						transition: blockedTransition,
						errorCode: "RUNTIME_SESSION_BLOCKED",
					}),
				).toBe(true);
				await expectBlockedOutcome(work, sibling, before, siblingBefore);
				// 已关闭的认领不能再次提交终态。
				expect(
					await store.finish({
						claim: owned,
						status: "failed",
						transition: blockedTransition,
						errorCode: "RUNTIME_SESSION_BLOCKED",
					}),
				).toBe(false);
			} finally {
				await store.close();
			}
		});

		it("settles the blocked Execution's pending supplement and stop in the same finish", async () => {
			const work = await seed();
			const { store, decision } = await claim(work.itemId, "blocked-worker");
			try {
				if (decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${decision.outcome}`);
				const owned = decision.claim;
				expect(
					await store.prepareRuntimeDispatch({
						claim: owned,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				// 被拒绝的 Turn 投递期间到达的补充指令与 stop。
				const messageId = await seedSupplement(work);
				await seedStop(work);
				expect(
					await store.finish({
						claim: owned,
						status: "failed",
						transition: blockedTransition,
						errorCode: "RUNTIME_SESSION_BLOCKED",
					}),
				).toBe(true);
				const outboxes = await client<{ id: string; status: string }[]>`
					select id, status from platform.outbox_items
					where scope_id = ${work.conversationId}
						and operation in ('conversation.turn.supplement.v1', 'conversation.turn.stop.v1')
					order by id
				`;
				expect(outboxes).toEqual([
					{
						id: `conversation:stop:${work.stopRequestId}`,
						status: "succeeded",
					},
					{ id: `conversation:supplement:${messageId}`, status: "failed" },
				]);
				const [message] = await client<
					{ status: string; failure_code: string | null }[]
				>`select status, failure_code from platform.conversation_messages where message_id = ${messageId}`;
				expect(message).toEqual({
					status: "failed",
					failure_code: "ORIGINAL_RESPONSE_NOT_STARTED",
				});
				const [stop] = await client<{ status: string }[]>`
					select status from platform.conversation_stops where execution_id = ${work.executionId}
				`;
				expect(stop?.status).toBe("completed");
			} finally {
				await store.close();
			}
		});

		it("converges a persisted V2 blocked rejection through Core without isolation", async () => {
			const work = await seed();
			const sibling = await seed();
			const before = await conversationState(work.conversationId);
			const siblingBefore = await conversationState(sibling.conversationId);
			const store = open();
			const runtimeHost = new FakeConversationRuntimeHostV1();
			runtimeHost.setResult({
				outcome: "rejected",
				code: "RUNTIME_SESSION_BLOCKED",
				message: "Runtime session is blocked by an unconfirmed turn",
				retryable: false,
			});
			try {
				const decision = await createConversationDispatchUseCaseV1(
					{
						store,
						runtimeHost,
						authorization: isolationAuthorization,
						events: {
							async persist() {
								throw new Error("A rejected Turn has no runtime events");
							},
						},
					},
					{ retryDelayMs: 0 },
				).dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "blocked-core-worker",
				});
				expect(decision).toEqual({ schemaVersion: 1, outcome: "rejected" });
				expect(runtimeHost.sideEffectCount()).toBe(1);
				await expectBlockedOutcome(work, sibling, before, siblingBefore);
			} finally {
				await store.close();
			}
		});
	});

	// #3314：附件读取在原生副作用前被平台明确拒绝，Runtime 持久化 RUNTIME_FILE_INPUT_REJECTED。
	describe("Runtime file input rejected before native side effects (#3314)", () => {
		const fileInputRejected = {
			outcome: "rejected",
			code: "RUNTIME_FILE_INPUT_REJECTED",
			message: "Runtime file input was rejected",
			retryable: false,
		} as const;
		const rejectedEvents = {
			async persist(): Promise<never> {
				throw new Error("A rejected Turn has no runtime events");
			},
		};

		async function expectRejectedOutcome(
			work: Awaited<ReturnType<typeof seed>>,
			code = "RUNTIME_FILE_INPUT_REJECTED",
		) {
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "failed",
			});
			const [conversation] = await client<{ status: string }[]>`
				select status from platform.conversations where id = ${work.conversationId}
			`;
			// 会话保持可用，不同于 RUNTIME_SESSION_BLOCKED。
			expect(conversation?.status).toBe("ready");
			const events = await client`
				select event_type, event_payload, source, runtime_cursor
				from platform.conversation_events
				where execution_id = ${work.executionId}
			`;
			expect(events).toEqual([
				{
					event_type: "execution.status",
					event_payload: { type: "execution.status", status: "failed" },
					source: "platform",
					runtime_cursor: null,
				},
			]);
			const [attempt] = await client`
				select payload->>'errorCode' as error_code from platform.persisted_events
				where stream_id = ${`outbox:${work.itemId}`} and event_type = 'outbox.failed'
			`;
			expect(attempt?.error_code).toBe(code);
		}

		async function expectSettledWork(
			work: Awaited<ReturnType<typeof seed>>,
			messageId: string,
		) {
			const outboxes = await client<{ id: string; status: string }[]>`
				select id, status from platform.outbox_items
				where scope_id = ${work.conversationId}
					and operation in ('conversation.turn.supplement.v1', 'conversation.turn.stop.v1')
				order by id
			`;
			expect(outboxes).toEqual([
				{
					id: `conversation:stop:${work.stopRequestId}`,
					status: "succeeded",
				},
				{ id: `conversation:supplement:${messageId}`, status: "failed" },
			]);
			const [message] = await client<
				{ status: string; failure_code: string | null }[]
			>`select status, failure_code from platform.conversation_messages where message_id = ${messageId}`;
			expect(message).toEqual({
				status: "failed",
				failure_code: "ORIGINAL_RESPONSE_NOT_STARTED",
			});
			const [stop] = await client<{ status: string }[]>`
				select status from platform.conversation_stops where execution_id = ${work.executionId}
			`;
			expect(stop?.status).toBe("completed");
		}

		// #3373：未提交重提用尽后的两个失败码同样在一次 finish 中收敛补充指令与 stop。
		it.each([
			"RUNTIME_FILE_INPUT_REJECTED",
			"RUNTIME_FILE_INPUT_UNAVAILABLE",
			"RUNTIME_SESSION_PREPARATION_FAILED",
		])(
			"fails the write-ahead Execution and settles its pending supplement and stop in one finish (%s)",
			async (errorCode) => {
				const work = await seed();
				const { store, decision } = await claim(work.itemId, "rejected-worker");
				try {
					if (decision.outcome !== "claimed")
						throw new Error(`Expected claim: ${decision.outcome}`);
					const owned = decision.claim;
					expect(
						await store.prepareRuntimeDispatch({
							claim: owned,
							leaseDurationMs: 30_000,
						}),
					).toBe(true);
					expect((await dispatchState(work))?.execution_status).toBe("unknown");
					// 附件读取期间到达的补充指令与 stop。
					const messageId = await seedSupplement(work);
					await seedStop(work);
					expect(
						await store.finish({
							claim: owned,
							status: "failed",
							transition: {
								executionStatus: "failed",
								conversationStatus: "ready",
							},
							errorCode,
						}),
					).toBe(true);
					await expectRejectedOutcome(work, errorCode);
					await expectSettledWork(work, messageId);
				} finally {
					await store.close();
				}
			},
		);

		it("keeps other rejected codes on their original supplement and stop convergence", async () => {
			const work = await seed();
			const { store, decision } = await claim(work.itemId, "rejected-worker");
			try {
				if (decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${decision.outcome}`);
				const owned = decision.claim;
				await store.prepareRuntimeDispatch({
					claim: owned,
					leaseDurationMs: 30_000,
				});
				const messageId = await seedSupplement(work);
				await seedStop(work);
				// 其他失败原因沿用原有语义：补充指令与 stop 由各自的认领收敛。
				expect(
					await store.finish({
						claim: owned,
						status: "failed",
						transition: {
							executionStatus: "failed",
							conversationStatus: "ready",
						},
						errorCode: "RUNTIME_MODEL_SELECTION_UNSUPPORTED",
					}),
				).toBe(true);
				const pending = await client<{ id: string; status: string }[]>`
					select id, status from platform.outbox_items
					where scope_id = ${work.conversationId}
						and operation in ('conversation.turn.supplement.v1', 'conversation.turn.stop.v1')
					order by id
				`;
				expect(pending).toEqual([
					{ id: `conversation:stop:${work.stopRequestId}`, status: "pending" },
					{ id: `conversation:supplement:${messageId}`, status: "pending" },
				]);
			} finally {
				await store.close();
			}
		});

		it("converges the rejected Turn through Core, releases Agent capacity and admits the next message (AC-1)", async () => {
			await seedCapacityAgent("agent-dispatch", 1);
			const work = await seed();
			const next = await seed();
			const store = open();
			const runtimeHost = new FakeConversationRuntimeHostV1();
			runtimeHost.setResult(fileInputRejected);
			try {
				const decision = await createConversationDispatchUseCaseV1(
					{
						store,
						runtimeHost,
						authorization: isolationAuthorization,
						events: rejectedEvents,
					},
					{ retryDelayMs: 0 },
				).dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "rejected-core-worker",
				});
				expect(decision).toEqual({ schemaVersion: 1, outcome: "rejected" });
				expect(runtimeHost.sideEffectCount()).toBe(1);
				await expectRejectedOutcome(work);
				// maximumConcurrentExecutions=1：失败终态不再占用 Agent 执行容量。
				const following = await claim(next.itemId, "next-worker");
				try {
					if (following.decision.outcome !== "claimed")
						throw new Error(`Expected claim: ${following.decision.outcome}`);
					expect(
						await following.store.prepareRuntimeDispatch({
							claim: following.decision.claim,
							leaseDurationMs: 30_000,
						}),
					).toBe(true);
				} finally {
					await following.store.close();
				}
			} finally {
				await store.close();
			}
		});

		it("settles a stop requested while the attachment was being read (AC-3)", async () => {
			const work = await seed();
			const store = open();
			const runtimeHost = new FakeConversationRuntimeHostV1();
			runtimeHost.setResult(fileInputRejected);
			let messageId: string | undefined;
			const dispatch = runtimeHost.dispatch.bind(runtimeHost);
			// 用户在 Turn 投递期间停止并补充指令；平台随后拒绝附件读取，Runtime 持久化拒绝。
			runtimeHost.dispatch = async (...args) => {
				messageId = await seedSupplement(work);
				await seedStop(work);
				return dispatch(...args);
			};
			try {
				const useCase = createConversationDispatchUseCaseV1(
					{
						store,
						runtimeHost,
						authorization: isolationAuthorization,
						events: rejectedEvents,
					},
					{ retryDelayMs: 0 },
				);
				expect(
					await useCase.dispatch({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "rejected-stop-worker",
					}),
				).toEqual({ schemaVersion: 1, outcome: "rejected" });
				if (!messageId) throw new Error("missing supplement");
				await expectRejectedOutcome(work);
				await expectSettledWork(work, messageId);
				// stop 已在同一事务收敛：不会再被认领，也不会重试或调用 Runtime。
				const stop = await claim(
					`conversation:stop:${work.stopRequestId}`,
					"stop-worker",
				);
				try {
					expect(stop.decision.outcome).not.toBe("claimed");
				} finally {
					await stop.store.close();
				}
				expect(runtimeHost.sideEffectCount()).toBe(1);
			} finally {
				await store.close();
			}
		});
	});

	// #3373：Runtime 报告未提交时退回投递前状态并有界重提；unknown 恢复按墙钟预算；只核实
	// 状态的恢复不以 Sandbox 就绪为前置。
	describe("unsubmitted Turns and wall-clock recovery (#3373)", () => {
		const notSubmitted = {
			outcome: "rejected",
			code: "RUNTIME_TURN_NOT_SUBMITTED",
			message: "Runtime turn was not submitted",
			reason: "file_input_unavailable",
			retryable: true,
		} as const;
		async function unknownSince(executionId: string) {
			const [row] = await client<{ unknown_since: Date | null }[]>`
				select unknown_since from platform.conversation_executions where execution_id = ${executionId}
			`;
			return row?.unknown_since;
		}

		it("measures recovery from the latest entry into unknown and clears it on leaving", async () => {
			const work = await seed();
			const first = await claim(work.itemId, "unknown-since-worker");
			try {
				if (first.decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${first.decision.outcome}`);
				expect(first.decision.claim.recoveryElapsedMs).toBeUndefined();
				expect(await unknownSince(work.executionId)).toBeNull();
				expect(
					await first.store.prepareRuntimeDispatch({
						claim: first.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(await unknownSince(work.executionId)).toBeInstanceOf(Date);
				// 模拟已经过去的时间；保持 unknown 的迁移不重置起点。
				await client`update platform.conversation_executions
					set unknown_since = clock_timestamp() - interval '301 seconds'
					where execution_id = ${work.executionId}`;
				expect(
					await first.store.retry({
						claim: first.decision.claim,
						retryDelayMs: 0,
						errorCode: "RUNTIME_UNAVAILABLE",
						transition: {
							executionStatus: "unknown",
							conversationStatus: "active",
						},
					}),
				).toBe(true);
			} finally {
				await first.store.close();
			}
			await waitForAvailableItem(work.itemId);
			const recovery = await claim(work.itemId, "recovery-worker");
			try {
				if (recovery.decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${recovery.decision.outcome}`);
				expect(recovery.decision.claim.executionStatus).toBe("unknown");
				expect(
					recovery.decision.claim.recoveryElapsedMs,
				).toBeGreaterThanOrEqual(301_000);
				// 核实到原 Turn 仍在运行：离开 unknown，计时清除。
				expect(
					await recovery.store.recordRuntimeResponse({
						claim: recovery.decision.claim,
						hostSessionRef: "host-session-unknown-since",
						transition: {
							executionStatus: "processing",
							conversationStatus: "active",
						},
					}),
				).toBe(true);
				expect(await unknownSince(work.executionId)).toBeNull();
			} finally {
				await recovery.store.close();
			}
		});

		it("returns an unsubmitted Turn to its pre-delivery state and projects bounded resubmissions", async () => {
			const work = await seed();
			const first = await claim(work.itemId, "not-submitted-worker");
			try {
				if (first.decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${first.decision.outcome}`);
				expect(first.decision.claim.notSubmittedResubmissions).toBeUndefined();
				await first.store.prepareRuntimeDispatch({
					claim: first.decision.claim,
					leaseDurationMs: 30_000,
				});
				expect(
					await first.store.releaseUnsentDispatch({
						claim: first.decision.claim,
						retryDelayMs: 0,
						errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
						hostSessionRef: "host-session-not-submitted",
					}),
				).toBe(true);
			} finally {
				await first.store.close();
			}
			expect(await dispatchState(work)).toMatchObject({
				status: "retry_scheduled",
				execution_status: "submitted",
			});
			expect(await unknownSince(work.executionId)).toBeNull();
			const [conversation] = await client<
				{ host_session_ref: string | null }[]
			>`select host_session_ref from platform.conversations where id = ${work.conversationId}`;
			expect(conversation?.host_session_ref).toBe("host-session-not-submitted");
			const [platformEvent] = await client`
				select 1 from platform.conversation_events
				where execution_id = ${work.executionId} and source = 'platform'
			`;
			// 没有进入 unknown，时间线不出现平台来源的待核实事件。
			expect(platformEvent).toBeUndefined();

			await waitForAvailableItem(work.itemId);
			const resubmission = await claim(work.itemId, "resubmission-worker");
			try {
				if (resubmission.decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${resubmission.decision.outcome}`);
				const resubmitted = resubmission.decision.claim;
				expect(resubmitted.executionStatus).toBe("submitted");
				expect(resubmitted.hostSessionRef).toBe("host-session-not-submitted");
				expect(resubmitted.notSubmittedResubmissions).toEqual({
					count: 1,
					elapsedMs: expect.any(Number),
				});
				await resubmission.store.prepareRuntimeDispatch({
					claim: resubmitted,
					leaseDurationMs: 30_000,
				});
				// 已记录的 Session Ref 不能被另一个 Ref 改写。
				expect(
					await resubmission.store.releaseUnsentDispatch({
						claim: resubmitted,
						retryDelayMs: 0,
						errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
						hostSessionRef: "host-session-foreign",
					}),
				).toBe(false);
			} finally {
				await resubmission.store.close();
			}
		});

		it("resubmits through Core with a new claim and admits the accepted resubmission", async () => {
			const work = await seed();
			const store = open();
			const runtimeHost = new FakeConversationRuntimeHostV1();
			const fences: number[] = [];
			const bindings: unknown[] = [];
			await client`insert into platform.external_services(id,model_endpoint_id,revision,active,verified,enabled_once) values('retry-relay','endpoint-dispatch',2,1,2,true)`;
			await client`insert into platform.external_service_versions(id,revision,url,credential) values('retry-relay',1,'https://a.example','{}'),('retry-relay',2,'https://b.example','{}')`;
			await client`update platform.conversation_executions set external_service_id='retry-relay',external_service_revision=1 where execution_id=${work.executionId}`;
			const original = runtimeHost.dispatch.bind(runtimeHost);
			runtimeHost.dispatch = async (request) => {
				fences.push(request.deliveryFence);
				// 第一次投递：Runtime 已核实本次 Turn 在原生提交点之前未提交。
				if (fences.length === 1)
					return {
						schemaVersion: 2,
						hostSessionRef: `host-session-${request.conversationId}`,
						operationId: request.executionId,
						result: notSubmitted,
					};
				return original(request);
			};
			try {
				const useCase = createConversationDispatchUseCaseV1(
					{
						store,
						runtimeHost,
						authorization: {
							async authorize(input) {
								bindings.push({
									service: input.claim.externalServiceBinding,
									key: input.claim.relayKeyBinding,
									execution: input.claim.executionId,
								});
								return isolationAuthorization.authorize(input);
							},
						},
						events: {
							async persist(): Promise<never> {
								throw new Error("No Runtime events in this fixture");
							},
						},
					},
					{ retryDelayMs: 0 },
				);
				expect(
					await useCase.dispatch({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "not-submitted-core-worker",
					}),
				).toEqual({
					schemaVersion: 1,
					outcome: "retry",
					retryScheduled: true,
					errorCode: "RUNTIME_TURN_NOT_SUBMITTED",
				});
				expect((await dispatchState(work))?.execution_status).toBe("submitted");
				await client`update platform.external_services set active=2 where id='retry-relay'`;
				await waitForAvailableItem(work.itemId);
				await useCase.dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "resubmission-core-worker",
				});
				expect(bindings.length).toBeGreaterThanOrEqual(2);
				for (const binding of bindings)
					expect(binding).toMatchObject({
						service: { id: "retry-relay", revision: 1 },
						key: {
							purpose: "personal",
							subjectId: "actor-dispatch",
							keyVersion: 1,
						},
						execution: work.executionId,
					});
				expect(fences).toHaveLength(2);
				expect(fences[1]).toBeGreaterThan(fences[0] ?? 0);
				expect(runtimeHost.sideEffectCount()).toBe(1);
				expect((await dispatchState(work))?.execution_status).not.toBe(
					"submitted",
				);
			} finally {
				await store.close();
				await client`truncate platform.external_services cascade`;
			}
		});

		it("wakes only the scheduled recovery of an Execution that is still unknown", async () => {
			const unknown = await seed("conversation.turn.submit.v1", {
				executionStatus: "unknown",
				hostSessionRef: "host-session-wake",
			});
			const processing = await seed("conversation.turn.submit.v1", {
				executionStatus: "processing",
				hostSessionRef: "host-session-wake-processing",
			});
			// 另一 Conversation 中受理不明的 Execution：不能借别的 Conversation 唤醒。
			const foreign = await seed("conversation.turn.submit.v1", {
				executionStatus: "unknown",
				hostSessionRef: "host-session-wake-foreign",
			});
			for (const work of [unknown, processing, foreign])
				await client`update platform.outbox_items
					set status = 'retry_scheduled', available_at = clock_timestamp() + interval '1 hour'
					where id = ${work.itemId}`;
			const transaction = new PostgresConversationExecutionTransactionV1({
				databaseUrl,
			});
			try {
				for (const work of [unknown, processing])
					await transaction.wakeUnknownExecutionRecovery({
						conversationId: work.conversationId,
						executionId: work.executionId,
					});
				await transaction.wakeUnknownExecutionRecovery({
					conversationId: processing.conversationId,
					executionId: foreign.executionId,
				});
			} finally {
				await transaction.close();
			}
			const rows = await client<
				{ id: string; status: string; available: boolean }[]
			>`select id, status, available_at <= clock_timestamp() as available
				from platform.outbox_items
				where id in (${unknown.itemId}, ${processing.itemId}, ${foreign.itemId})
				order by id`;
			expect(Object.fromEntries(rows.map((row) => [row.id, row]))).toEqual({
				[unknown.itemId]: {
					id: unknown.itemId,
					status: "retry_scheduled",
					available: true,
				},
				[processing.itemId]: {
					id: processing.itemId,
					status: "retry_scheduled",
					available: false,
				},
				[foreign.itemId]: {
					id: foreign.itemId,
					status: "retry_scheduled",
					available: false,
				},
			});
			// 唤醒不改变 Execution 状态，也不释放占用。
			expect((await dispatchState(unknown))?.execution_status).toBe("unknown");
		});

		it("keeps status-only recovery claimable while the Sandbox is not ready, but not a first delivery", async () => {
			const work = await seed();
			await client`update platform.session_sandbox_allocations
				set status = 'unknown' where conversation_id = ${work.conversationId}`;
			// 首次投递仍等待 Sandbox 就绪。
			const firstDiscovery = open();
			try {
				expect(
					await firstDiscovery.findDispatchable({ limit: 256 }),
				).not.toContainEqual(expect.objectContaining({ itemId: work.itemId }));
			} finally {
				await firstDiscovery.close();
			}
			const waiting = await claim(work.itemId, "first-delivery-worker");
			try {
				expect(waiting.decision.outcome).toBe("busy");
			} finally {
				await waiting.store.close();
			}
			// Owner 重启等期间 Execution 受理不明：只核实状态的恢复继续推进。
			await client`update platform.conversation_executions
				set status = 'unknown' where execution_id = ${work.executionId}`;
			const discovering = open();
			try {
				expect(
					await discovering.findDispatchable({ limit: 256 }),
				).toContainEqual(expect.objectContaining({ itemId: work.itemId }));
			} finally {
				await discovering.close();
			}
			const recovery = await claim(work.itemId, "status-recovery-worker");
			try {
				if (recovery.decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${recovery.decision.outcome}`);
				expect(recovery.decision.claim.recoveryElapsedMs).toEqual(
					expect.any(Number),
				);
				expect(
					await recovery.store.prepareRuntimeDispatch({
						claim: recovery.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
			} finally {
				await recovery.store.close();
			}
		});
	});

	it("atomically admits verified Agent capacity across Workers and retains it through takeover and failed terminal commit", async () => {
		await seedCapacityAgent("agent-dispatch", 1);
		const first = await seed();
		const second = await seed();
		const otherAgent = await seed(undefined, { agentId: "agent-other" });
		const workers = await Promise.all([
			claim(first.itemId, "capacity-worker-1"),
			claim(second.itemId, "capacity-worker-2"),
			claim(otherAgent.itemId, "capacity-worker-3"),
		]);
		const current = workers.map((worker) => {
			if (worker.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			return { store: worker.store, claim: worker.decision.claim };
		});
		let takeover: Awaited<ReturnType<typeof claim>> | undefined;
		try {
			const results = await Promise.all(
				current.map(({ store, claim }) =>
					store.prepareRuntimeDispatch({ claim, leaseDurationMs: 30_000 }),
				),
			);
			expect(results.slice(0, 2).sort()).toEqual(
				["capacity_wait", true].sort(),
			);
			expect(results[2]).toBe(true);
			const admittedIndex = results[0] === true ? 0 : 1;
			const admitted = current[admittedIndex];
			const waiting = current[1 - admittedIndex];
			if (!admitted || !waiting) throw new Error("Missing fixture");
			expect(
				(
					await dispatchState({
						itemId: waiting.claim.itemId,
						executionId: waiting.claim.executionId,
					})
				)?.execution_status,
			).toBe("submitted");
			await client`update platform.outbox_items set lease_expires_at = now() - interval '1 second' where id = ${admitted.claim.itemId}`;
			takeover = await claim(
				admitted.claim.itemId,
				"capacity-worker-restarted",
			);
			if (takeover.decision.outcome !== "claimed")
				throw new Error("Expected takeover");
			const reclaimed = takeover.decision.claim;
			expect(reclaimed.executionStatus).toBe("unknown");
			expect(
				await takeover.store.prepareRuntimeDispatch({
					claim: reclaimed,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await waiting.store.prepareRuntimeDispatch({
					claim: waiting.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe("capacity_wait");
			expect(
				await takeover.store.retry({
					claim: reclaimed,
					retryDelayMs: 0,
					errorCode: "RUNTIME_UNAVAILABLE",
					transition: {
						executionStatus: "submitted",
						conversationStatus: "active",
					},
				}),
			).toBe(false);
			await client.unsafe(`create function platform.conversation_dispatch_failure() returns trigger language plpgsql as $$ begin
				if new.status = 'completed' then raise exception 'synthetic terminal failure'; end if; return new; end $$`);
			await client.unsafe(`create trigger conversation_dispatch_failure before update on platform.conversation_executions
				for each row execute function platform.conversation_dispatch_failure()`);
			const terminal = {
				claim: reclaimed,
				status: "succeeded" as const,
				transition: {
					executionStatus: "completed" as const,
					conversationStatus: "ready" as const,
				},
			};
			await expect(takeover.store.finish(terminal)).rejects.toThrow();
			expect(
				await waiting.store.prepareRuntimeDispatch({
					claim: waiting.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe("capacity_wait");
			await client.unsafe(
				"drop trigger conversation_dispatch_failure on platform.conversation_executions",
			);
			expect(await takeover.store.finish(terminal)).toBe(true);
			expect(
				await waiting.store.prepareRuntimeDispatch({
					claim: waiting.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await waiting.store.prepareRuntimeDispatch({
					claim: waiting.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
		} finally {
			await Promise.all([
				...workers.map((worker) => worker.store.close()),
				takeover?.store.close(),
			]);
		}
	});

	it.each([
		"missing",
		"image",
		"resources",
		"configuration",
		"lifecycle",
		"stopped",
	])(
		"does not reserve new capacity for %s deployment evidence",
		async (drift) => {
			const work = await seed();
			const state = await seedCapacityAgent();
			if (drift === "missing") {
				const { executionCapacity: _removed, ...version } = state.verified;
				await client`update platform.workload_reconciliations set state = ${client.json({ ...state, candidate: version, verified: version })} where agent_id = 'agent-dispatch'`;
			} else if (drift === "image" || drift === "resources") {
				const capacity = {
					...state.verified.executionCapacity,
					...(drift === "image"
						? { imageDigest: `sha256:${"e".repeat(64)}` }
						: { resourceProfileRef: "different" }),
				};
				const version = { ...state.verified, executionCapacity: capacity };
				await client`update platform.workload_reconciliations set state = ${client.json({ ...state, candidate: version, verified: version })} where agent_id = 'agent-dispatch'`;
			} else if (drift === "configuration") {
				await client`update platform.agents set current_configuration_revision = 5 where id = 'agent-dispatch'`;
			} else if (drift === "lifecycle") {
				await client`update platform.agent_applications set workload_revision = 5, fence = 5 where agent_id = 'agent-dispatch'`;
			}
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				// #4077：认领时 Agent 已停止的未发送 Turn 直接失败；这里覆盖认领之后才停止的竞争。
				if (drift === "stopped")
					await client`update platform.agent_applications set status = 'stopped', desired_state = 'stopped', service_availability = null where agent_id = 'agent-dispatch'`;
				expect(
					await store.prepareRuntimeDispatch({
						claim: decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe("capacity_unavailable");
				expect((await dispatchState(work))?.execution_status).toBe("submitted");
			} finally {
				await store.close();
			}
		},
	);

	it.each([
		{ runtime: false, prepared: true, runtimeRevision: 4 },
		{ runtime: true, prepared: "capacity_unavailable", runtimeRevision: 5 },
	] as const)(
		"dispatches an accepted Turn after a configuration revision unless it changes Runtime inputs (runtime: $runtime, ADR-0028)",
		async ({ runtime, prepared, runtimeRevision }) => {
			const work = await seed();
			await reviseConfiguration("agent-dispatch", { runtime });
			const authorization = new PostgresTaskAuthorizationStoreV1({
				databaseUrl,
			});
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				// The Execution keeps the model pin of the Runtime revision it was accepted on.
				expect(decision.claim.modelConfigurationRevision).toBe(4);
				// Run authorization compares the Workload with the Runtime revision.
				await expect(
					authorization.readExecution(work.executionId),
				).resolves.toMatchObject({ configurationRevision: runtimeRevision });
				expect(
					await store.prepareRuntimeDispatch({
						claim: decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(prepared);
				expect((await dispatchState(work))?.execution_status).toBe(
					prepared === true ? "unknown" : "submitted",
				);
			} finally {
				await Promise.all([store.close(), authorization.close()]);
			}
		},
	);

	it("allows occupied execution recovery and controls without a remaining capacity profile", async () => {
		const work = await seed(undefined, { executionStatus: "processing" });
		await client`update platform.workload_reconciliations set state = state #- '{verified,executionCapacity}' #- '{candidate,executionCapacity}'`;
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const messageId = await seedSupplement(work);
			const supplement = await claim(`conversation:supplement:${messageId}`);
			try {
				if (supplement.decision.outcome !== "claimed")
					throw new Error("Expected supplement");
				expect(
					await supplement.store.prepareRuntimeDispatch({
						claim: supplement.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
			} finally {
				await supplement.store.close();
			}
			await seedStop(work);
			const stop = await claim(`conversation:stop:${work.stopRequestId}`);
			try {
				if (stop.decision.outcome !== "claimed")
					throw new Error("Expected stop");
				expect(
					await stop.store.prepareRuntimeDispatch({
						claim: stop.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
			} finally {
				await stop.store.close();
			}
		} finally {
			await store.close();
		}
	});

	it.each(["turn", "stop"])(
		"rejects ambiguous original operations during %s recovery",
		async (kind) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "processing",
				hostSessionRef: "host-original",
			});
			if (kind === "stop") await seedStop(work);
			const { store, decision } = await claim(
				kind === "stop"
					? `conversation:stop:${work.stopRequestId}`
					: work.itemId,
			);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected an owned claim");
				expect(
					await store.readRuntimeState({ claim: decision.claim }),
				).toMatchObject({ hostSessionRef: "host-original" });
				await client`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id)
				select ${`conversation:regenerate:${work.executionId}`}, scope_type, scope_id, 'conversation.turn.regenerate.v1', payload, trace_id, request_id
				from platform.outbox_items where id = ${work.itemId}`;
				expect(
					await store.readRuntimeState({ claim: decision.claim }),
				).toBeNull();
			} finally {
				await store.close();
			}
		},
	);

	it("derives recovery digest from accepted input and rejects expired or foreign leases", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			legacySelection: true,
		});
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed")
				throw new Error("Expected an owned claim");
			const expected = createHash("sha256")
				.update(
					JSON.stringify({
						agentId: "agent-dispatch",
						conversationId: work.conversationId,
						executionId: work.executionId,
						input: { attachments: [], text: "bounded dispatch fixture" },
						kind: "submit-turn",
						sessionGeneration: 1,
						turnId: work.turnId,
					}),
				)
				.digest("base64url");
			const state = await store.readRuntimeState({ claim: decision.claim });
			expect(state).toMatchObject({
				originalOperationDigest: expected,
				hostSessionRef: null,
				runtimeCursor: null,
				executionStatus: "submitted",
				stopPending: false,
			});
			expect(
				await store.readRuntimeState({
					claim: {
						...decision.claim,
						input: { text: "caller-substituted-body", attachments: [] },
					},
				}),
			).toEqual(state);
			expect(
				await store.readRuntimeState({
					claim: { ...decision.claim, actorId: "other-user" },
				}),
			).toBeNull();
			await client`update platform.outbox_items set lease_expires_at = now() - interval '1 second' where id = ${work.itemId}`;
			expect(
				await store.readRuntimeState({ claim: decision.claim }),
			).toBeNull();
		} finally {
			await store.close();
		}
	});

	it("discovers only due Conversation work without taking another Worker's lease", async () => {
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			const due = await seed();
			const future = await seed();
			const leased = await seed();
			const expired = await seed();
			const foreignScope = await seed();
			const foreignOperation = await seed();
			await client`update platform.outbox_items
				set available_at = clock_timestamp() + interval '1 hour'
				where id = ${future.itemId}`;
			await client`update platform.outbox_items set scope_type = 'agent'
				where id = ${foreignScope.itemId}`;
			await client`update platform.outbox_items set operation = 'agent.workload.reconcile.v1'
				where id = ${foreignOperation.itemId}`;
			for (const work of [leased, expired]) {
				expect(
					await store.claim({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "other-worker",
						leaseDurationMs: 60_000,
					}),
				).toMatchObject({ outcome: "claimed" });
			}
			await client`update platform.outbox_items
				set lease_expires_at = clock_timestamp() - interval '1 second'
				where id = ${expired.itemId}`;
			const before = await client`select id, status, lease_owner, delivery_fence
				from platform.outbox_items order by id`;
			const found = await store.findDispatchable({ limit: 256 });
			expect(found.map((item) => item.itemId).sort()).toEqual(
				[due.itemId, expired.itemId].sort(),
			);
			expect(
				await client`select id, status, lease_owner, delivery_fence
					from platform.outbox_items order by id`,
			).toEqual(before);
		} finally {
			await store.close();
		}
	});

	it("keeps ordinary Turns visible when Sandbox retries fill a discovery page", async () => {
		const work = await seed();
		const sandboxIds = Array.from(
			{ length: 300 },
			(_, index) =>
				`conversation:sandbox:fairness-${String(index).padStart(3, "0")}`,
		);
		await client`
			insert into platform.outbox_items
				(id, scope_type, scope_id, operation, payload, trace_id, request_id,
				 status, available_at, created_at, updated_at)
			select id, 'conversation', ${work.conversationId},
				'conversation.sandbox.reconcile.v1', '{}'::jsonb,
				'fairness-trace', 'fairness-request', 'retry_scheduled', now(), now(), now()
			from unnest(${sandboxIds}::text[]) as id
		`;
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			const page = await store.findDispatchable({ limit: 256 });
			expect(page).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.turn.submit.v1",
			});
			expect(
				page.filter(
					(item) => item.operation === "conversation.sandbox.reconcile.v1",
				),
			).toHaveLength(255);
		} finally {
			await store.close();
		}
	});

	// #2919：#2951 之前写入的历史参数摘要让 native capability 条目永远认领不到。
	it.each([
		["cancelled", "failed"],
		["submitted", "stale"],
	] as const)(
		"retires a native capability item with an invalid payload only when its %s execution is terminal (#2919)",
		async (executionStatus, outcome) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
			});
			const parameters = "summarize files";
			await client`update platform.conversation_executions set status = ${executionStatus}
				where execution_id = ${work.executionId}`;
			await client`update platform.outbox_items
				set operation = 'conversation.native-capability.invoke.v1', status = 'retry_scheduled',
					payload = ${client.json({
						schemaVersion: 1,
						conversationId: work.conversationId,
						executionId: work.executionId,
						agentId: "agent-dispatch",
						actorId: "actor-dispatch",
						channelId: "web",
						turnId: "turn-native",
						sessionGeneration: 1,
						capabilityId: "a".repeat(64),
						capabilityKind: "skill",
						directoryRevision: "b".repeat(64),
						capabilitySourceVersion: "1.0.0",
						parameters,
						// 历史算法：对 JSON 编码后的参数取摘要。
						parametersDigest: createHash("sha256")
							.update(JSON.stringify(parameters))
							.digest("hex"),
					})}
				where id = ${work.itemId}`;
			const { store, decision } = await claim(work.itemId);
			try {
				expect(decision).toEqual({ outcome });
				const [row] = await client<
					{ status: string; delivery_fence: number }[]
				>`
					select status, delivery_fence::int from platform.outbox_items where id = ${work.itemId}`;
				const events = await client<
					{ event_type: string; code: string | null }[]
				>`
					select event_type, payload->>'errorCode' as code from platform.persisted_events
					where stream_id = ${`outbox:${work.itemId}`}`;
				if (outcome === "failed") {
					expect(row).toEqual({ status: "failed", delivery_fence: 1 });
					expect(events).toEqual([
						{
							event_type: "outbox.failed",
							code: "NATIVE_CAPABILITY_PAYLOAD_INVALID",
						},
					]);
				} else {
					expect(row).toEqual({ status: "retry_scheduled", delivery_fence: 0 });
					expect(events).toEqual([]);
				}
			} finally {
				await store.close();
			}
		},
	);

	// #4077：Agent 已停止、停用或故障未恢复时，已占位但确认未发送的 Turn 以原因明确失败
	// （Runtime HLD §8.4），不再按 AUTHORIZATION_UNAVAILABLE 无限重试。
	describe("never-sent submitted Turn of an Agent that cannot run (#4077)", () => {
		const fault = {
			status: "available",
			desiredState: "running",
			serviceAvailability: "unavailable",
			failureCode: "reconciliation_failed",
		};

		async function setAgent(agent: {
			status: string;
			desiredState: string;
			serviceAvailability: string | null;
			failureCode: string | null;
		}) {
			await client`update platform.agent_applications
				set status = ${agent.status}, desired_state = ${agent.desiredState},
					service_availability = ${agent.serviceAvailability},
					failure_code = ${agent.failureCode}
				where agent_id = 'agent-dispatch'`;
		}

		// 与现场一致：此前的认领已经按 AUTHORIZATION_UNAVAILABLE 重新安排过。
		async function retriedOnce(work: Awaited<ReturnType<typeof seed>>) {
			const first = await claim(work.itemId);
			try {
				if (first.decision.outcome !== "claimed")
					throw new Error(`Expected claim: ${first.decision.outcome}`);
				expect(
					await first.store.retry({
						claim: first.decision.claim,
						retryDelayMs: 0,
						errorCode: "AUTHORIZATION_UNAVAILABLE",
						transition: {},
					}),
				).toBe(true);
			} finally {
				await first.store.close();
			}
			await waitForAvailableItem(work.itemId);
		}

		async function attemptEvents(work: Awaited<ReturnType<typeof seed>>) {
			return client<{ event_type: string; code: string | null }[]>`
				select event_type, payload->>'errorCode' as code from platform.persisted_events
				where stream_id = ${`outbox:${work.itemId}`} order by sequence`;
		}

		it.each([
			{ label: "fault not recovered", ...fault },
			{
				label: "stopped",
				status: "stopped",
				desiredState: "stopped",
				serviceAvailability: null,
				failureCode: null,
			},
			{
				label: "disabled",
				status: "disabled",
				desiredState: "stopped",
				serviceAvailability: null,
				failureCode: null,
			},
		])(
			"fails the Turn with AGENT_UNAVAILABLE when the Agent is $label",
			async (agent) => {
				const work = await seed();
				await retriedOnce(work);
				await setAgent(agent);
				const failed = await claim(work.itemId);
				try {
					expect(failed.decision).toEqual({ outcome: "failed" });
				} finally {
					await failed.store.close();
				}
				expect(await dispatchState(work)).toEqual({
					status: "failed",
					outbox_fence: 2,
					execution_status: "failed",
					execution_fence: 1,
				});
				const [conversation] = await client<{ status: string }[]>`
					select status from platform.conversations where id = ${work.conversationId}`;
				expect(conversation?.status).toBe("ready");
				expect(
					await client`select event_type, event_payload, source from platform.conversation_events
						where execution_id = ${work.executionId}`,
				).toEqual([
					{
						event_type: "execution.status",
						event_payload: { type: "execution.status", status: "failed" },
						source: "platform",
					},
				]);
				expect(await attemptEvents(work)).toEqual([
					{
						event_type: "outbox.retry_scheduled",
						code: "AUTHORIZATION_UNAVAILABLE",
					},
					{ event_type: "outbox.failed", code: "AGENT_UNAVAILABLE" },
				]);
				// 与 Core reject 一致，用户消息不改写。
				const [message] = await client<{ status: string }[]>`
					select status from platform.conversation_messages where message_id = ${work.messageId}`;
				expect(message?.status).toBe("submitted");
				const again = await claim(work.itemId);
				try {
					expect(again.decision).toEqual({ outcome: "failed" });
				} finally {
					await again.store.close();
				}
			},
		);

		it.each(["starting", "updating"])(
			"keeps claiming the Turn while the Agent is %s",
			async (serviceAvailability) => {
				const work = await seed();
				await retriedOnce(work);
				await setAgent({
					status: "available",
					desiredState: "running",
					serviceAvailability,
					failureCode: null,
				});
				const { store, decision } = await claim(work.itemId);
				try {
					expect(decision.outcome).toBe("claimed");
				} finally {
					await store.close();
				}
				expect(await dispatchState(work)).toMatchObject({
					status: "processing",
					execution_status: "submitted",
				});
			},
		);

		it.each([false, true])(
			"discovers and settles an unsent submitted Turn after Agent/Sandbox stop (pinned=%s, #4266)",
			async (pinned) => {
				const work = await acceptedKeyWork("web");
				const first = await claim(work.itemId);
				try {
					if (first.decision.outcome !== "claimed")
						throw new Error("Expected original claim");
					if (pinned) {
						expect(
							await first.store.prepareRuntimeDispatch({
								claim: first.decision.claim,
								leaseDurationMs: 30000,
							}),
						).toBe(true);
						expect(
							await first.store.releaseUnsentDispatch({
								claim: first.decision.claim,
								retryDelayMs: 0,
								errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
							}),
						).toBe(true);
					} else {
						expect(
							await first.store.retry({
								claim: first.decision.claim,
								retryDelayMs: 0,
								errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
								transition: {},
							}),
						).toBe(true);
					}
				} finally {
					await first.store.close();
				}
				await setAgent({
					status: "stopped",
					desiredState: "stopped",
					serviceAvailability: null,
					failureCode: null,
				});
				await client`update platform.session_sandbox_allocations set status='stopped',desired_state='stopped' where conversation_id=${work.conversationId}`;
				const store = open();
				let runtimeCalls = 0;
				const host = new FakeConversationRuntimeHostV1();
				host.dispatch = async () => {
					runtimeCalls++;
					throw new Error("An unsent stopped Turn cannot be dispatched");
				};
				const useCase = createConversationDispatchUseCaseV1({
					store,
					runtimeHost: host,
					authorization: {
						async authorize() {
							throw new Error(
								"Unsent stop must settle inside the original claim",
							);
						},
					},
					events: {
						async persist() {
							throw new Error("No Runtime event available");
						},
					},
				});
				try {
					expect(await store.findDispatchable({ limit: 256 })).toContainEqual(
						expect.objectContaining({ itemId: work.itemId }),
					);
					expect(
						await useCase.dispatch({
							schemaVersion: 1,
							itemId: work.itemId,
							workerId: "stopped-unsent",
						}),
					).toMatchObject({ outcome: "rejected" });
					expect(await dispatchState(work)).toMatchObject({
						status: "failed",
						execution_status: "failed",
					});
					expect(await attemptEvents(work)).toContainEqual({
						event_type: "outbox.failed",
						code: "AGENT_UNAVAILABLE",
					});
					expect(runtimeCalls).toBe(0);
					expect(
						await client`select event_id from platform.conversation_events where execution_id=${work.executionId} and source='runtime'`,
					).toHaveLength(0);
					expect(
						await client`select execution_id from platform.conversation_executions where conversation_id=${work.conversationId}`,
					).toHaveLength(1);
					expect(
						await client`select id from platform.outbox_items where scope_type='conversation' and scope_id=${work.conversationId} and operation='conversation.turn.submit.v1'`,
					).toHaveLength(1);
				} finally {
					await store.close();
				}
			},
		);

		it.each([
			{
				label: "acceptance",
				pin: {
					runtime_submit_protocol: "v4",
					original_operation_digest: "a".repeat(43),
					accepted_original_host_session_ref: "host-session-existing",
				},
			},
			{ label: "cursor", pin: { last_runtime_cursor: "original-cursor" } },
			{
				label: "Host drift",
				pin: {
					runtime_submit_protocol: "v4",
					original_operation_digest: "a".repeat(43),
					original_submit_host_session_ref: "other-host",
				},
			},
			{ label: "fence drift", pin: { delivery_fence: 99 } },
		])(
			"does not discover stopped submitted cleanup with $label (#4266)",
			async ({ pin }) => {
				const work = await seed();
				await retriedOnce(work);
				await client`update platform.conversation_executions set ${client(pin)} where execution_id=${work.executionId}`;
				await setAgent({
					status: "stopped",
					desiredState: "stopped",
					serviceAvailability: null,
					failureCode: null,
				});
				await client`update platform.session_sandbox_allocations set status='stopped',desired_state='stopped' where conversation_id=${work.conversationId}`;
				const store = open();
				try {
					expect(
						await store.findDispatchable({ limit: 256 }),
					).not.toContainEqual(
						expect.objectContaining({ itemId: work.itemId }),
					);
					const result = await store.claim({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "refused-cleanup",
						leaseDurationMs: 30000,
					});
					expect(result.outcome).not.toBe("failed");
					expect(await dispatchState(work)).toMatchObject({
						status: "retry_scheduled",
						execution_status: "submitted",
					});
				} finally {
					await store.close();
				}
			},
		);

		it.each([
			{
				label: "a Runtime cursor",
				pin: { last_runtime_cursor: "cursor-4077" },
			},
			{
				label: "an accepted original Host Session",
				pin: {
					runtime_submit_protocol: "v4",
					original_operation_digest: "a".repeat(43),
					accepted_original_host_session_ref: "host-accepted-4077",
				},
			},
			{
				label: "a pin to another Host Session",
				pin: {
					runtime_submit_protocol: "v4",
					original_operation_digest: "a".repeat(43),
					original_submit_host_session_ref: "host-elsewhere-4077",
				},
			},
		])(
			"leaves a Turn with $label to the existing recovery path",
			async ({ pin }) => {
				const work = await seed();
				await retriedOnce(work);
				await client`update platform.conversation_executions set ${client(pin)}
					where execution_id = ${work.executionId}`;
				await setAgent(fault);
				const { store, decision } = await claim(work.itemId);
				try {
					expect(decision.outcome).not.toBe("failed");
				} finally {
					await store.close();
				}
				expect(await dispatchState(work)).toMatchObject({
					execution_status: "submitted",
				});
				expect(await attemptEvents(work)).toEqual([
					{
						event_type: "outbox.retry_scheduled",
						code: "AUTHORIZATION_UNAVAILABLE",
					},
				]);
			},
		);

		it("lets a pending stop cancel the Turn instead of failing it", async () => {
			const work = await seed();
			await retriedOnce(work);
			await seedStop(work);
			await setAgent(fault);
			const { store, decision } = await claim(work.itemId);
			try {
				expect(decision).toEqual({ outcome: "succeeded" });
			} finally {
				await store.close();
			}
			expect(await dispatchState(work)).toMatchObject({
				execution_status: "cancelled",
			});
			expect(await attemptEvents(work)).toEqual([
				{
					event_type: "outbox.retry_scheduled",
					code: "AUTHORIZATION_UNAVAILABLE",
				},
			]);
		});
	});

	it("filters unready business work until the Sandbox is ready", async () => {
		const work = await seed();
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			await client`update platform.session_sandbox_allocations
				set status = 'stopped', desired_state = 'stopped', resource_observation = ${client.json({ status: "stopped" })}
				where conversation_id = ${work.conversationId}`;
			expect(
				(await store.findDispatchable({ limit: 256 })).some(
					(item) => item.itemId === work.itemId,
				),
			).toBe(false);
			expect(
				await client`select attempt_count from platform.outbox_items where id = ${work.itemId}`,
			).toEqual([{ attempt_count: 0 }]);

			await markSessionSandboxReadyFixture(client, work.conversationId);
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.turn.submit.v1",
			});
			await client`update platform.outbox_items
				set operation = 'conversation.native-capability.invoke.v1'
				where id = ${work.itemId}`;
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.native-capability.invoke.v1",
			});
		} finally {
			await store.close();
		}
	});

	it("discovers status-only recovery for a processing Turn without a ready Sandbox (#3373)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "historical-host",
		});
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			await client`update platform.session_sandbox_allocations
				set status = 'unknown', desired_state = 'stopped',
					resource_observation = ${client.json({ status: "ready", resources: [] })}
				where conversation_id = ${work.conversationId}`;
			await client`update platform.agent_applications
				set status = 'available', desired_state = 'running', service_availability = 'starting'
				where agent_id = 'agent-dispatch'`;
			// #3373：只核实状态的恢复不以 Sandbox 就绪为前置；Owner 重启 Agent 期间同样可发现。
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.turn.submit.v1",
			});
			await client`update platform.agent_applications
				set status = 'stopped', desired_state = 'stopped', service_availability = null
				where agent_id = 'agent-dispatch'`;
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.turn.submit.v1",
			});
		} finally {
			await store.close();
		}
	});

	it("keeps a native capability without a recorded Host Session Ref behind Sandbox readiness (#3373)", async () => {
		// 没有 Host Session Ref 时 Core 只能重放投递，不是只核实状态的恢复。
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "unknown",
			hostSessionRef: null,
		});
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			await client`update platform.session_sandbox_allocations
				set status = 'unknown' where conversation_id = ${work.conversationId}`;
			await client`update platform.outbox_items
				set operation = 'conversation.native-capability.invoke.v1'
				where id = ${work.itemId}`;
			expect(await store.findDispatchable({ limit: 256 })).not.toContainEqual(
				expect.objectContaining({ itemId: work.itemId }),
			);
			await client`update platform.conversations
				set host_session_ref = 'host-session-native-recovery'
				where id = ${work.conversationId}`;
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: work.itemId,
				operation: "conversation.native-capability.invoke.v1",
			});
		} finally {
			await store.close();
		}
	});

	it("prepares status-only recovery without reserving an unready Sandbox (#3373)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "historical-host",
		});
		await client`update platform.agent_applications
			set status = 'available', desired_state = 'running', service_availability = 'starting'
			where agent_id = 'agent-dispatch'`;
		await client`update platform.session_sandbox_allocations
			set status = 'unknown', desired_state = 'stopped',
				resource_observation = ${client.json({ status: "ready", resources: [] })}
			where conversation_id = ${work.conversationId}`;
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			// #3373：Agent 重启中时也准备只核实状态的恢复，不预留新的执行容量。
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect((await dispatchState(work))?.execution_status).toBe("processing");
			await client`update platform.agent_applications
				set status = 'stopped', desired_state = 'stopped', service_availability = null
				where agent_id = 'agent-dispatch'`;
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
		} finally {
			await store.close();
		}
	});

	it("filters stopped lifecycle-free reconciliation even with stale ready allocation", async () => {
		const { work, itemId, store } =
			await seedSandboxPrepareIntent("discovery-stopped");
		try {
			await client`update platform.agent_applications
				set status = 'stopped', desired_state = 'stopped', service_availability = null
				where agent_id = 'agent-dispatch'`;
			// Keep a stale ready-looking allocation to prove reconciliation does not
			// fall through to the business readiness branch.
			await client`update platform.session_sandbox_allocations
				set status = 'ready', desired_state = 'running', resource_fence = 1,
					resource_observation = ${client.json({ status: "ready" })}
				where conversation_id = ${work.conversationId}`;
			expect(
				(await store.findDispatchable({ limit: 256 })).some(
					(item) => item.itemId === itemId,
				),
			).toBe(false);

			await client`update platform.agent_applications
				set status = 'available', desired_state = 'running', service_availability = 'ready'
				where agent_id = 'agent-dispatch'`;
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId,
				operation: "conversation.sandbox.reconcile.v1",
			});
		} finally {
			await store.close();
		}
	});

	it("keeps lifecycle and expired waiting exceptions discoverable", async () => {
		const { itemId, store } = await seedSandboxPrepareIntent(
			"discovery-lifecycle",
		);
		try {
			await client`update platform.agent_applications
				set status = 'stopped', desired_state = 'stopped', service_availability = null
				where agent_id = 'agent-dispatch'`;
			await client`update platform.outbox_items
				set payload = payload || ${client.json({
					lifecycle: { schemaVersion: 1 },
				})}
				where id = ${itemId}`;
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId,
				operation: "conversation.sandbox.reconcile.v1",
			});

			const waiting = await seed("conversation.turn.submit.v1", {
				executionStatus: "waiting",
			});
			await client`update platform.session_sandbox_allocations
				set status = 'stopped', desired_state = 'stopped', resource_observation = ${client.json({ status: "stopped" })}
				where conversation_id = ${waiting.conversationId}`;
			await client`update platform.outbox_items
				set available_at = 'infinity'
				where id = ${waiting.itemId}`;
			await client`update platform.conversation_executions
				set created_at = clock_timestamp() - interval '2 minutes',
					task_wait_deadline = clock_timestamp() - interval '1 second'
				where execution_id = ${waiting.executionId}`;
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: waiting.itemId,
				operation: "conversation.turn.submit.v1",
			});
		} finally {
			await store.close();
		}
	});

	it("rotates bounded discovery past an outstanding item and includes stop work", async () => {
		const store = new PostgresConversationDispatchStoreV1({ databaseUrl });
		try {
			const turn = await seed();
			const stop = await seed("conversation.turn.stop.v1");
			const first = await store.findDispatchable({ limit: 1 });
			expect(first).toHaveLength(1);
			const second = await store.findDispatchable({
				limit: 1,
				afterItemId: first[0]?.itemId,
			});
			expect(second).toHaveLength(1);
			expect(new Set([...first, ...second].map((item) => item.itemId))).toEqual(
				new Set([turn.itemId, stop.itemId]),
			);
			expect([...first, ...second]).toContainEqual({
				itemId: stop.itemId,
				operation: "conversation.turn.stop.v1",
			});
			expect(
				await store.findDispatchable({
					limit: 1,
					afterItemId: second[0]?.itemId,
				}),
			).toEqual(first);
		} finally {
			await store.close();
		}
	});

	it("claims a Turn and prepares unknown delivery only after authorization", async () => {
		const work = await seed();
		const first = await claim(work.itemId);
		try {
			expect(first.decision).toMatchObject({
				outcome: "claimed",
				claim: {
					itemId: work.itemId,
					conversationId: work.conversationId,
					executionId: work.executionId,
					deliveryFence: 1,
					executionDeliveryFence: 1,
					executionStatus: "submitted",
					modelConfigurationRevision: 4,
					modelOptionId: "model-option-dispatch",
					reasoningLevel: "medium",
					input: { text: "bounded dispatch fixture", attachments: [] },
				},
			});
			const second = await claim(work.itemId, "worker-2");
			try {
				expect(second.decision).toEqual({ outcome: "busy" });
			} finally {
				await second.store.close();
			}
			const row = await dispatchState(work);
			expect(row).toMatchObject({
				status: "processing",
				outbox_fence: 1,
				execution_status: "submitted",
				execution_fence: 1,
			});
			if (first.decision.outcome !== "claimed") {
				throw new Error("Expected claim");
			}
			await expect(
				first.store.prepareRuntimeDispatch({
					claim: first.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(true);
			await expect(dispatchState(work)).resolves.toMatchObject({
				execution_status: "unknown",
				execution_fence: 1,
			});
		} finally {
			await first.store.close();
		}
	});

	it("preserves V1 recovery for a legacy outbox without frozen selection", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			legacySelection: true,
		});
		const { store, decision } = await claim(work.itemId);
		try {
			expect(decision).toMatchObject({
				outcome: "claimed",
				claim: {
					modelConfigurationRevision: null,
					modelOptionId: null,
					reasoningLevel: null,
				},
			});
		} finally {
			await store.close();
		}
	});

	it("atomically cancels an unaccepted Turn when its stop is already pending", async () => {
		const work = await seed();
		await seedStop(work);
		const supplementMessageId = await seedSupplement(work);
		const { store, decision } = await claim(work.itemId);
		try {
			expect(decision).toEqual({ outcome: "succeeded" });
			const [state] = await client`
				select turn_outbox.status as turn_status,
					turn_outbox.delivery_fence::int as turn_fence,
					stop_outbox.status as stop_status,
					stop_outbox.delivery_fence::int as stop_fence,
					e.status as execution_status,
					e.delivery_fence::int as execution_fence,
					s.status as stop_request_status,
					supplement.status as supplement_status,
					supplement.failure_code as supplement_failure_code,
					supplement_outbox.status as supplement_outbox_status
				from platform.outbox_items turn_outbox
				join platform.outbox_items stop_outbox
					on stop_outbox.id = ${`conversation:stop:${work.stopRequestId}`}
				join platform.conversation_executions e
					on e.execution_id = ${work.executionId}
				join platform.conversation_stops s
					on s.execution_id = e.execution_id
				join platform.conversation_messages supplement
					on supplement.message_id = ${supplementMessageId}
				join platform.outbox_items supplement_outbox
					on supplement_outbox.id = ${`conversation:supplement:${supplementMessageId}`}
				where turn_outbox.id = ${work.itemId}
			`;
			expect(state).toEqual({
				turn_status: "succeeded",
				turn_fence: 0,
				stop_status: "succeeded",
				stop_fence: 0,
				execution_status: "cancelled",
				execution_fence: 0,
				stop_request_status: "completed",
				supplement_status: "failed",
				supplement_failure_code: "ORIGINAL_RESPONSE_NOT_STARTED",
				supplement_outbox_status: "failed",
			});
			await expectPlatformCancellationEvent(work);
		} finally {
			await store.close();
		}
	});

	it("releases the original Turn lease after a concurrent stop commits cancellation", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await seedStop(work);
			const stop = await store.claim({
				schemaVersion: 1,
				itemId: `conversation:stop:${work.stopRequestId}`,
				workerId: "stop-worker",
				leaseDurationMs: 30_000,
			});
			if (stop.outcome !== "claimed") throw new Error("Expected stop claim");
			expect(
				await store.recordRuntimeResponse({
					claim: stop.claim,
					hostSessionRef: "host-session-existing",
					transition: {
						executionStatus: "cancelled",
						conversationStatus: "ready",
					},
				}),
			).toBe(true);
			expect(
				await store.finish({
					claim: stop.claim,
					status: "succeeded",
					transition: {},
				}),
			).toBe(true);
			// The old business event stream fails before it sees the terminal event.
			// Its immutable claim still asks to mark the original Turn unknown.
			expect(
				await store.retry({
					claim: decision.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_UNAVAILABLE",
					transition: {
						executionStatus: "unknown",
						conversationStatus: "active",
					},
				}),
			).toBe(true);
			const [released] = await client`
				select status, lease_owner, lease_expires_at from platform.outbox_items
				where id = ${work.itemId}
			`;
			expect(released).toEqual({
				status: "retry_scheduled",
				lease_owner: null,
				lease_expires_at: null,
			});
			expect(await dispatchState(work)).toMatchObject({
				execution_status: "cancelled",
				execution_fence: decision.claim.executionDeliveryFence,
			});
			const [conversation] =
				await client`select status from platform.conversations where id = ${work.conversationId}`;
			expect(conversation?.status).toBe("ready");
			const recovered = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "recovery-worker",
				leaseDurationMs: 30_000,
			});
			expect(recovered).toMatchObject({
				outcome: "claimed",
				claim: {
					executionId: work.executionId,
					turnId: work.turnId,
					executionStatus: "cancelled",
					deliveryFence: decision.claim.deliveryFence + 1,
					executionDeliveryFence: decision.claim.executionDeliveryFence,
				},
			});
			// Relaxing stop bookkeeping must not permit the old Worker after takeover.
			expect(
				await store.renew({ claim: decision.claim, leaseDurationMs: 30_000 }),
			).toBe(false);
			expect(
				await store.retry({
					claim: decision.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_UNAVAILABLE",
					transition: {},
				}),
			).toBe(false);
			expect(
				await store.finish({
					claim: decision.claim,
					status: "succeeded",
					transition: {},
				}),
			).toBe(false);
		} finally {
			await store.close();
		}
	});

	it("recovers the stopped original Turn facts and ACKs from the committed cursor without another submit", async () => {
		const work = await seed();
		const authorizationRecordId = `authorization-${work.executionId}`;
		await client`insert into platform.task_authorization_records (id, execution_id, boundary) values (${authorizationRecordId}, ${work.executionId}, ${client.json(
			{
				schemaVersion: 1,
				principal: { kind: "user", id: "actor-dispatch" },
				agentId: "agent-dispatch",
				channelId: "web",
				identityRevision: "identity-1",
				agentAuthorizationRevision: "authorization-dispatch",
				accessSources: [{ kind: "user", userId: "actor-dispatch" }],
			},
		)}) on conflict (execution_id) do nothing`;
		await client`insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
			values (${`acceptance-${work.executionId}`}, 'trace-original', 'user', 'actor-dispatch', 'task.authorization.accepted', 'execution', ${work.executionId}, 'succeeded', 'request-original', 'agent-dispatch', ${client.json({ authorizationRecordId })})`;
		const store = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		const claims: ConversationDispatchClaimV1[] = [];
		const acknowledgements: string[] = [];
		const eventRequests: { afterCursor?: string; runtimeGrant: unknown }[] = [];
		let submits = 0;
		const fact = (
			phase: "intent" | "started" | "unknown",
			sequence: number,
		): ConversationRuntimeOperationEventV2 => ({
			schemaVersion: 2,
			adapterEventKey: `model-${phase}`,
			executionId: work.executionId,
			cursor: `cursor-${sequence}`,
			occurredAt: `2026-09-14T12:00:0${sequence}Z`,
			type: "operation",
			payload: {
				kind: "model",
				phase,
				operationRef: "original-model",
				attemptRef: "original-attempt",
				model: {
					configVersion: "config-4",
					modelOptionId: "model-option-dispatch",
					modelId: "model",
					reasoningLevel: "medium",
				},
			},
		});
		const runtimeHost: ConversationRuntimeHostPortV1 = {
			async dispatch(request) {
				submits += 1;
				return {
					schemaVersion: 2,
					hostSessionRef: "host-session-existing",
					operationId: request.messageId ?? request.executionId,
					result: { outcome: "accepted", status: "running" },
				};
			},
			// A stop ACK did not persist an original terminal source; confirm it before the resumed ACK/events.
			async recoverOriginalStatus() {
				return {
					schemaVersion: 2,
					hostSessionRef: "host-session-existing",
					executionId: work.executionId,
					outcome: "found",
					status: "cancelled",
				};
			},
			async recoverStatus() {
				throw new Error(
					"Terminal recovery must only drain the original events",
				);
			},
			async *events(request) {
				eventRequests.push(request);
				if (request.runtimeGrant === "business") {
					yield fact("intent", 1);
					yield fact("started", 2);
					await seedStop(work);
					const stop = await store.claim({
						schemaVersion: 1,
						itemId: `conversation:stop:${work.stopRequestId}`,
						workerId: "stop-worker",
						leaseDurationMs: 30_000,
					});
					if (stop.outcome !== "claimed")
						throw new Error("Expected stop claim");
					expect(
						await store.recordRuntimeResponse({
							claim: stop.claim,
							hostSessionRef: "host-session-existing",
							transition: {
								executionStatus: "cancelled",
								conversationStatus: "ready",
							},
						}),
					).toBe(true);
					expect(
						await store.finish({
							claim: stop.claim,
							status: "succeeded",
							transition: {},
						}),
					).toBe(true);
					throw new ConversationRuntimeHostError("RUNTIME_UNAVAILABLE", true);
				}
				yield fact("unknown", 3);
				yield {
					schemaVersion: 1,
					adapterEventKey: "cancelled",
					executionId: work.executionId,
					cursor: "cursor-4",
					occurredAt: "2026-09-14T12:00:04Z",
					type: "completed",
					payload: { status: "cancelled" },
				};
			},
			async acknowledge(request) {
				const [execution] =
					await client`select last_runtime_cursor from platform.conversation_executions where execution_id = ${work.executionId}`;
				expect(execution?.last_runtime_cursor).toBe(request.confirmedCursor);
				acknowledgements.push(request.confirmedCursor);
			},
		};
		const useCase = createConversationDispatchUseCaseV1(
			{
				store,
				runtimeHost,
				events,
				authorization: {
					async authorize({ claim }) {
						claims.push(claim);
						return {
							outcome: "allowed",
							authority: {
								schemaVersion: 1,
								agentId: claim.agentId,
								actorId: claim.actorId,
								channelId: claim.channelId,
								conversationId: claim.conversationId,
								executionId: claim.executionId,
								turnId: claim.turnId,
								sessionGeneration: claim.sessionGeneration,
								authorizationRevision: claim.authorizationRevision,
								runtimeGrant:
									claim.executionStatus === "cancelled"
										? "control"
										: "business",
								...(claim.executionStatus === "cancelled"
									? { controlOnly: true as const }
									: {}),
							},
						};
					},
				},
			},
			{ leaseDurationMs: 30_000, retryDelayMs: 0 },
		);
		try {
			const command = {
				schemaVersion: 1 as const,
				itemId: work.itemId,
				workerId: "original-worker",
			};
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "retry",
				retryScheduled: true,
			});
			expect(eventRequests).toHaveLength(1);
			// Model facts share the next cumulative ACK, which the stopped business
			// stream never reached (#1525).
			expect(acknowledgements).toEqual([]);
			expect(await dispatchState(work)).toMatchObject({
				status: "retry_scheduled",
				execution_status: "cancelled",
			});
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "accepted",
			});
			expect(submits).toBe(1);
			expect(
				eventRequests.map(({ afterCursor, runtimeGrant }) => ({
					afterCursor,
					runtimeGrant,
				})),
			).toEqual([
				{ afterCursor: undefined, runtimeGrant: "business" },
				{ afterCursor: "cursor-2", runtimeGrant: "control" },
			]);
			// The control drain first confirms the committed cursor, then the
			// terminal event.
			expect(acknowledgements).toEqual(["cursor-2", "cursor-4"]);
			expect(claims[1]).toMatchObject({
				executionId: work.executionId,
				turnId: work.turnId,
				executionDeliveryFence: claims[0]?.executionDeliveryFence,
			});
			const saved =
				await client`select adapter_event_key from platform.conversation_events where execution_id = ${work.executionId} order by sequence`;
			expect(saved.map((event) => event.adapter_event_key)).toEqual([
				"model-intent",
				"model-started",
				"model-unknown",
				"cancelled",
			]);
			expect(await dispatchState(work)).toMatchObject({
				status: "succeeded",
				execution_status: "cancelled",
				execution_fence: claims[0]?.executionDeliveryFence,
			});
		} finally {
			await transaction.close();
			await store.close();
		}
	});

	it.each(["renew", "retry", "finish"] as const)(
		"keeps owned Turn %s bookkeeping valid while stop is pending",
		async (operation) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "processing",
				hostSessionRef: "host-session-existing",
			});
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				await seedStop(work);
				const result =
					operation === "renew"
						? await store.renew({
								claim: decision.claim,
								leaseDurationMs: 30_000,
							})
						: operation === "retry"
							? await store.retry({
									claim: decision.claim,
									retryDelayMs: 0,
									errorCode: "RUNTIME_UNAVAILABLE",
									transition: {},
								})
							: await store.finish({
									claim: decision.claim,
									status: "succeeded",
									transition: {},
								});
				expect(result).toBe(true);
				expect(await dispatchState(work)).toMatchObject({
					execution_status: "processing",
					execution_fence: decision.claim.executionDeliveryFence,
				});
			} finally {
				await store.close();
			}
		},
	);

	it("releases a claim at once when stop becomes pending during authorization (#2534)", async () => {
		const work = await seed();
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(decision.claim.stopPending).toBe(false);
			// stop 在认领之后才被受理：认领作废，但租约没有丢。
			await seedStop(work);
			await expect(
				store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe("stop_changed");
			// 条目立即可被重新认领，不用等租约到期；Execution 没有被占用容量。
			const [item] = await client<
				{
					status: string;
					lease_owner: string | null;
					lease_expires_at: Date | null;
					available: boolean;
				}[]
			>`
				select status, lease_owner, lease_expires_at,
					available_at <= clock_timestamp() as available
				from platform.outbox_items where id = ${work.itemId}
			`;
			expect(item).toEqual({
				status: "retry_scheduled",
				lease_owner: null,
				lease_expires_at: null,
				available: true,
			});
			expect((await dispatchState(work))?.execution_status).toBe("submitted");
			// 下一次认领看到 stop，在与认领互斥的事务里直接终结未投递的 Turn。
			const takeover = await claim(work.itemId, "worker-2");
			try {
				expect(takeover.decision).toEqual({ outcome: "succeeded" });
				expect(await dispatchState(work)).toMatchObject({
					status: "succeeded",
					outbox_fence: 1,
					execution_status: "cancelled",
					execution_fence: 1,
				});
			} finally {
				await takeover.store.close();
			}
		} finally {
			await store.close();
		}
	});

	it("projects the latest stop or revocation control record into the runtime state (#2152)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "submitted",
			hostSessionRef: "host-original",
		});
		const claimed = await claim(work.itemId);
		try {
			if (claimed.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			const current = claimed.decision.claim;
			const authorizationId = `authorization-${work.executionId}`;
			await client`insert into platform.task_authorization_records (id, execution_id, boundary)
				values (${authorizationId}, ${work.executionId}, ${client.json({
					schemaVersion: 1,
					principal: { kind: "user", id: "actor-dispatch" },
					agentId: "agent-dispatch",
					channelId: "web",
					identityRevision: "identity-original",
					agentAuthorizationRevision: "authorization-dispatch",
					accessSources: [
						{ kind: "organization", organizationId: "original-team" },
					],
				})}) on conflict (id) do nothing`;
			const insert = (id: string, reason: string, at: string) => client`
				insert into platform.task_control_records (id, execution_id, authorization_record_id, reason, created_at)
				values (${id}, ${work.executionId}, ${authorizationId}, ${reason}, ${at}::timestamptz)`;
			expect(
				await claimed.store.readRuntimeState({ claim: current }),
			).not.toHaveProperty("latchedControlReason");
			// recovery 记录不是闩锁。
			await insert("control-2152-recovery", "recovery", "2026-10-13T00:00:01Z");
			expect(
				await claimed.store.readRuntimeState({ claim: current }),
			).not.toHaveProperty("latchedControlReason");
			await insert(
				"control-2152-revoked",
				"authorization_revoked",
				"2026-10-13T00:00:02Z",
			);
			expect(
				await claimed.store.readRuntimeState({ claim: current }),
			).toMatchObject({ latchedControlReason: "authorization_revoked" });
			await insert("control-2152-stop", "stop", "2026-10-13T00:00:03Z");
			expect(
				await claimed.store.readRuntimeState({ claim: current }),
			).toMatchObject({ latchedControlReason: "stop" });
		} finally {
			await claimed.store.close();
		}
	});

	describe("stop on a V4 Turn whose submit was never claimed (#2674)", () => {
		it("reads the Runtime state, with the same original digest as after a delivery", async () => {
			// 默认夹具：Web V4 Execution，submitted，delivery_fence=0（提交还没被认领过）。
			const work = await seed("conversation.turn.submit.v1");
			await seedStop(work);
			const stopItem = `conversation:stop:${work.stopRequestId}`;
			const stop = await claim(stopItem);
			let stopDigest: string | undefined;
			try {
				if (stop.decision.outcome !== "claimed")
					throw new Error("Expected stop claim");
				expect(stop.decision.claim).toMatchObject({
					executionStatus: "submitted",
					stopPending: true,
					executionDeliveryFence: 0,
				});
				const state = await stop.store.readRuntimeState({
					claim: stop.decision.claim,
				});
				expect(state).toMatchObject({
					executionStatus: "submitted",
					stopPending: true,
				});
				stopDigest = state?.originalOperationDigest;
				expect(stopDigest).toMatch(/^[A-Za-z0-9_-]{43}$/);
			} finally {
				await stop.store.close();
			}
			// fence 不进入原操作摘要：投递过一次（fence 为 1）之后再读，摘要不变。
			await client`update platform.outbox_items
				set lease_expires_at = now() - interval '1 second' where id = ${stopItem}`;
			await client`update platform.conversation_executions
				set delivery_fence = 1 where execution_id = ${work.executionId}`;
			const again = await claim(stopItem);
			try {
				if (again.decision.outcome !== "claimed")
					throw new Error("Expected stop claim");
				expect(again.decision.claim.executionDeliveryFence).toBe(1);
				expect(
					(await again.store.readRuntimeState({ claim: again.decision.claim }))
						?.originalOperationDigest,
				).toBe(stopDigest);
			} finally {
				await again.store.close();
			}
		});

		it("lets the stop claim cancel the unaccepted Turn locally", async () => {
			const work = await seed("conversation.turn.submit.v1");
			await seedStop(work);
			const { store, decision } = await claim(
				`conversation:stop:${work.stopRequestId}`,
			);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected stop claim");
				// 授权被拒时 Core 先读运行时状态，再按 #2662 本地取消；读取不能先抛异常。
				await expect(
					store.readRuntimeState({ claim: decision.claim }),
				).resolves.toMatchObject({ stopPending: true });
				await expect(
					store.cancelUnaccepted({ claim: decision.claim }),
				).resolves.toBe(true);
				expect(await dispatchState(work)).toMatchObject({
					execution_status: "cancelled",
					execution_fence: 0,
				});
				const [stop] = await client`
					select request.status, outbox.status as outbox_status
					from platform.conversation_stops request
					join platform.outbox_items outbox
						on outbox.id = ${`conversation:stop:${work.stopRequestId}`}
					where request.execution_id = ${work.executionId}
				`;
				expect(stop).toEqual({
					status: "completed",
					outbox_status: "succeeded",
				});
				await expectPlatformCancellationEvent(work);
			} finally {
				await store.close();
			}
		});

		it("leaves a submit that another Worker is delivering to its own claim", async () => {
			const work = await seed("conversation.turn.submit.v1");
			await seedStop(work);
			// 提交正被另一个 Worker 持有（投递中）：由它自己的认领看到 stop 再处理（#2548）。
			await client`update platform.outbox_items
				set status = 'processing', lease_owner = 'worker-delivering',
					lease_expires_at = now() + interval '30 seconds'
				where id = ${work.itemId}`;
			const { store, decision } = await claim(
				`conversation:stop:${work.stopRequestId}`,
			);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected stop claim");
				await expect(
					store.cancelUnaccepted({ claim: decision.claim }),
				).resolves.toBe(false);
				expect(await dispatchState(work)).toMatchObject({
					status: "processing",
					execution_status: "submitted",
				});
			} finally {
				await store.close();
			}
		});
	});

	it("cancels an unknown Turn after RuntimeHost confirms it was not accepted", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "unknown",
			hostSessionRef: "host-session-existing",
		});
		await seedStop(work);
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(decision.claim).toMatchObject({
				executionStatus: "unknown",
				stopPending: true,
				executionDeliveryFence: 1,
			});
			await expect(
				store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(true);
			await expect(
				store.cancelUnaccepted({ claim: decision.claim }),
			).resolves.toBe(true);
			expect(await dispatchState(work)).toMatchObject({
				status: "succeeded",
				execution_status: "cancelled",
				execution_fence: 1,
			});
			const [stop] = await client`
				select request.status, outbox.status as outbox_status
				from platform.conversation_stops request
				join platform.outbox_items outbox
					on outbox.id = ${`conversation:stop:${work.stopRequestId}`}
				where request.execution_id = ${work.executionId}
			`;
			expect(stop).toEqual({ status: "completed", outbox_status: "succeeded" });
			await expectPlatformCancellationEvent(work);
		} finally {
			await store.close();
		}
	});

	it("atomically cancels a prepared Turn when stop wins during key delivery", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "unknown",
			executionFence: 1,
			hostSessionRef: "host-session-existing",
		});
		await client`update platform.outbox_items
			set delivery_fence = 1 where id = ${work.itemId}`;
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await seedStop(work);
			expect(decision.claim.stopPending).toBe(false);
			await expect(
				store.cancelAccepted({ claim: decision.claim }),
			).resolves.toBe(true);
			expect(await dispatchState(work)).toMatchObject({
				status: "succeeded",
				execution_status: "cancelled",
				execution_fence: 2,
			});
			const [stop] = await client`
				select request.status, outbox.status as outbox_status
				from platform.conversation_stops request
				join platform.outbox_items outbox
					on outbox.id = ${`conversation:stop:${work.stopRequestId}`}
				where request.execution_id = ${work.executionId}`;
			expect(stop).toEqual({ status: "completed", outbox_status: "succeeded" });
			await expectPlatformCancellationEvent(work);
		} finally {
			await store.close();
		}
	});

	it("completes the stop record when recovery timeout fails the claim", async () => {
		const work = await seed("conversation.turn.stop.v1", {
			executionStatus: "unknown",
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await expect(
				store.finish({
					claim: decision.claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_RECOVERY_TIMEOUT",
				}),
			).resolves.toBe(true);
			const [stop] = await client`
				select request.status, outbox.status as outbox_status
				from platform.conversation_stops request
				join platform.outbox_items outbox
					on outbox.id = ${work.itemId}
				where request.execution_id = ${work.executionId}
			`;
			expect(stop).toEqual({ status: "completed", outbox_status: "failed" });
		} finally {
			await store.close();
		}
	});

	describe("a stop accepted after the Runtime accepted the submit (#2675)", () => {
		it("still records the Runtime response, leaving the stop pending for its own claim", async () => {
			const work = await seed();
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				expect(decision.claim.stopPending).toBe(false);
				expect(
					await store.prepareRuntimeDispatch({
						claim: decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				// Runtime 已受理这次提交、受理结果还没落库时，stop 被受理。
				await seedStop(work);
				await expect(
					store.recordRuntimeResponse({
						claim: decision.claim,
						hostSessionRef: "host-session-dispatch",
						transition: {
							executionStatus: "processing",
							conversationStatus: "active",
						},
					}),
				).resolves.toBe(true);
				const [state] = await client`
					select c.host_session_ref, e.status as execution_status,
						request.status as stop_status, stop_item.status as stop_outbox_status
					from platform.conversations c
					join platform.conversation_executions e on e.conversation_id = c.id
					join platform.conversation_stops request on request.execution_id = e.execution_id
					join platform.outbox_items stop_item
						on stop_item.id = ${`conversation:stop:${work.stopRequestId}`}
					where c.id = ${work.conversationId}
				`;
				// 记录下来之后，stop 工作项看到的是可停止的 processing Turn。
				expect(state).toEqual({
					host_session_ref: "host-session-dispatch",
					execution_status: "processing",
					stop_status: "submitted",
					stop_outbox_status: "pending",
				});
			} finally {
				await store.close();
			}
		});

		it("keeps the stop claim's own response strict when its stop changed", async () => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "processing",
				hostSessionRef: "host-session-existing",
			});
			await seedStop(work);
			const { store, decision } = await claim(
				`conversation:stop:${work.stopRequestId}`,
			);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected stop claim");
				expect(decision.claim.stopPending).toBe(true);
				// 这条 stop 已经被别的路径收口：stop 认领不能再记录自己的 Runtime 响应。
				await client`update platform.conversation_stops set status = 'completed'
					where execution_id = ${work.executionId}`;
				await expect(
					store.recordRuntimeResponse({
						claim: decision.claim,
						hostSessionRef: "host-session-existing",
						transition: {
							executionStatus: "cancelled",
							conversationStatus: "ready",
						},
					}),
				).resolves.toBe(false);
				expect(await dispatchState(work)).toMatchObject({
					execution_status: "processing",
				});
			} finally {
				await store.close();
			}
		});
	});

	it("persists the opaque Host ref and terminal result before completing outbox", async () => {
		const work = await seed();
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			await expect(
				store.recordRuntimeResponse({
					claim: decision.claim,
					hostSessionRef: "host-session-dispatch",
					transition: {
						executionStatus: "processing",
						conversationStatus: "active",
					},
				}),
			).resolves.toBe(true);
			await expect(
				store.finish({
					claim: decision.claim,
					status: "succeeded",
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
				}),
			).resolves.toBe(true);
			const [state] = await client`
				select c.host_session_ref, c.status as conversation_status,
					e.status as execution_status, o.status as outbox_status,
					(select count(*)::int from platform.persisted_events
					 where stream_id = ${`outbox:${work.itemId}`}) as attempt_events
				from platform.conversations c
				join platform.conversation_executions e on e.conversation_id = c.id
				join platform.outbox_items o on o.id = ${work.itemId}
				where c.id = ${work.conversationId}
			`;
			expect(state).toEqual({
				host_session_ref: "host-session-dispatch",
				conversation_status: "ready",
				execution_status: "completed",
				outbox_status: "succeeded",
				attempt_events: 1,
			});
			await expect(
				store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "worker-2",
					leaseDurationMs: 30_000,
				}),
			).resolves.toEqual({ outcome: "succeeded" });
		} finally {
			await store.close();
		}
	});

	it("invalidates an expired Worker's result after fence takeover", async () => {
		const work = await seed();
		const first = await claim(work.itemId, "worker-old", 30_000);
		if (first.decision.outcome !== "claimed") throw new Error("Expected claim");
		await client`
			update platform.outbox_items
			set lease_expires_at = clock_timestamp() - interval '1 second'
			where id = ${work.itemId}
		`;
		const second = await claim(work.itemId, "worker-new", 30_000);
		try {
			if (second.decision.outcome !== "claimed")
				throw new Error("Expected takeover");
			expect(
				await second.store.prepareRuntimeDispatch({
					claim: second.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(second.decision.claim.deliveryFence).toBe(2);
			expect(second.decision.claim.executionDeliveryFence).toBe(2);
			await expect(
				first.store.recordRuntimeResponse({
					claim: first.decision.claim,
					hostSessionRef: "host-session-stale",
					transition: { executionStatus: "processing" },
				}),
			).resolves.toBe(false);
			await expect(
				second.store.recordRuntimeResponse({
					claim: second.decision.claim,
					hostSessionRef: "host-session-current",
					transition: { executionStatus: "processing" },
				}),
			).resolves.toBe(true);
		} finally {
			await first.store.close();
			await second.store.close();
		}
	});

	it("keeps supplementary and stop fences independent from the Execution fence", async () => {
		for (const operation of [
			"conversation.turn.supplement.v1",
			"conversation.turn.stop.v1",
		] as const) {
			const work = await seed(operation, {
				executionStatus: "processing",
				executionFence: 7,
				hostSessionRef: "host-session-existing",
			});
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				expect(decision.claim.deliveryFence).toBe(1);
				expect(decision.claim.executionDeliveryFence).toBe(7);
				await expect(
					store.finish({
						claim: decision.claim,
						status: "succeeded",
						transition:
							operation === "conversation.turn.stop.v1"
								? {
										executionStatus: "cancelled",
										conversationStatus: "ready",
									}
								: {},
					}),
				).resolves.toBe(true);
				const [execution] = await client`
					select delivery_fence::int as fence, status
					from platform.conversation_executions
					where execution_id = ${work.executionId}
				`;
				expect(execution?.fence).toBe(7);
				expect(execution?.status).toBe(
					operation === "conversation.turn.stop.v1"
						? "cancelled"
						: "processing",
				);
				if (operation === "conversation.turn.stop.v1") {
					const [stop] = await client`
						select status from platform.conversation_stops
						where execution_id = ${work.executionId}
					`;
					expect(stop?.status).toBe("completed");
				}
			} finally {
				await store.close();
			}
		}
	});

	// #3375：补充指令转入排队（工程 Spec §12.5）。
	describe("supplementary instructions queued when they cannot enter the original reply (#3375)", () => {
		async function authorize(work: Awaited<ReturnType<typeof seed>>) {
			await client`insert into platform.task_authorization_records(id, execution_id, boundary)
				values (${`authorization-${work.executionId}`}, ${work.executionId}, ${client.json(
					{
						schemaVersion: 1,
						principal: { kind: "user", id: "actor-dispatch" },
						agentId: "agent-dispatch",
						channelId: "web",
						identityRevision: "identity-dispatch",
						agentAuthorizationRevision: "authorization-dispatch",
						accessSources: [{ kind: "user", userId: "actor-dispatch" }],
					},
				)}) on conflict (execution_id) do nothing`;
		}
		async function laterSupplement(
			work: Awaited<ReturnType<typeof seed>>,
			name: string,
		) {
			const messageId = `${name}-${work.messageId}`;
			await client`
				insert into platform.conversation_messages
					(message_id, conversation_id, actor_id, role, text, execution_id,
					 status, created_at, updated_at)
				values (${messageId}, ${work.conversationId}, 'actor-dispatch', 'user',
					${name}, ${work.executionId}, 'submitted', now(), now())
			`;
			await client`
				insert into platform.outbox_items
					(id, scope_type, scope_id, operation, payload, trace_id, request_id,
					 available_at, created_at, updated_at)
				values (${`conversation:supplement:${messageId}`}, 'conversation',
					${work.conversationId}, 'conversation.turn.supplement.v1', ${client.json(
						{
							schemaVersion: 1,
							conversationId: work.conversationId,
							executionId: work.executionId,
							messageId,
							turnId: work.turnId,
							sessionGeneration: 1,
							modelConfigurationRevision: 4,
							modelOptionId: "model-option-dispatch",
							reasoningLevel: "medium",
						},
					)}, ${`trace-${name}`}, ${`request-${name}`},
					now() + interval '1 hour', clock_timestamp(), clock_timestamp())
			`;
			return messageId;
		}
		const stateOf = (messageIds: readonly string[]) =>
			client<
				{
					message_id: string;
					message_status: string;
					failure_code: string | null;
					execution_id: string;
					execution_status: string;
					task_wait_order: string | null;
					deadline_minutes: number | null;
					turn_available: string | null;
					supplement_status: string;
					waiting_events: number;
					authorizations: number;
				}[]
			>`
				select message.message_id, message.status as message_status,
					message.failure_code, message.execution_id,
					execution.status as execution_status,
					execution.task_wait_order::text,
					round(extract(epoch from execution.task_wait_deadline - now()) / 60)::int
						as deadline_minutes,
					(select available_at::text from platform.outbox_items
						where id = 'conversation:turn:' || message.execution_id) as turn_available,
					supplement.status as supplement_status,
					(select count(*)::int from platform.conversation_events event
						where event.execution_id = message.execution_id
							and event.event_type = 'task.status'
							and event.event_payload->>'status' = 'waiting') as waiting_events,
					(select count(*)::int from platform.task_authorization_records record
						where record.execution_id = message.execution_id) as authorizations
				from platform.conversation_messages message
				join platform.conversation_executions execution
					on execution.execution_id = message.execution_id
				join platform.outbox_items supplement
					on supplement.id = 'conversation:supplement:' || message.message_id
				where message.message_id = any(${messageIds as string[]}::text[])
				order by array_position(${messageIds as string[]}::text[], message.message_id)
			`;

		async function legacyQueueSupplement(
			work: Awaited<ReturnType<typeof seed>>,
			messageId: string,
			mode: "requeue" | "ordinary" | "ambiguous" = "requeue",
		) {
			const executionId = randomUUID();
			const turnId = randomUUID();
			await client.begin(async (tx) => {
				// The pre-feature INSERT intentionally omits queued_supplement_message_id.
				await tx`insert into platform.conversation_executions
					(execution_id,conversation_id,sandbox_id,agent_id,actor_id,principal_type,
					 channel_id,turn_id,status,session_generation,delivery_fence,
					 authorization_revision,model_configuration_revision,model_option_id,
					 reasoning_level,execution_source,relay_key_purpose,relay_key_subject_id,
					 relay_key_id,relay_key_version,task_wait_order,task_wait_deadline,
					 last_event_sequence,created_at,updated_at)
					select ${executionId},conversation_id,sandbox_id,agent_id,actor_id,principal_type,
					 channel_id,${turnId},'waiting',session_generation,0,
					 authorization_revision,model_configuration_revision,model_option_id,
					 reasoning_level,execution_source,relay_key_purpose,relay_key_subject_id,
					 relay_key_id,relay_key_version,
					 (select coalesce(max(task_wait_order),0)+1 from platform.conversation_executions where agent_id=e.agent_id),
					 clock_timestamp()+interval '10 minutes',1,clock_timestamp(),clock_timestamp()
					from platform.conversation_executions e where execution_id=${work.executionId}`;
				if (mode === "ordinary") return;
				await tx`insert into platform.task_authorization_records(id,execution_id,boundary)
					select ${randomUUID()},${executionId},boundary from platform.task_authorization_records where execution_id=${work.executionId}`;
				await tx`update platform.conversation_messages set execution_id=${executionId},updated_at=clock_timestamp() where message_id=${messageId}`;
				await tx`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,trace_id,request_id,available_at)
					select ${`conversation:turn:${executionId}`},'conversation',conversation_id,'conversation.turn.submit.v1',
					jsonb_build_object('schemaVersion',1,'conversationId',conversation_id,'executionId',execution_id,
					 'messageId',${messageId}::text,'turnId',turn_id,'sessionGeneration',session_generation,
					 'modelConfigurationRevision',model_configuration_revision,'modelOptionId',model_option_id,'reasoningLevel',reasoning_level),
					'trace-legacy','request-legacy','infinity'::timestamptz
					from platform.conversation_executions where execution_id=${executionId}`;
				await tx`update platform.outbox_items set status='succeeded',lease_owner=null,lease_expires_at=null
					where id=${`conversation:supplement:${messageId}`}`;
				if (mode === "ambiguous") {
					const extra = randomUUID();
					await tx`insert into platform.conversation_messages(message_id,conversation_id,actor_id,role,text,execution_id,status,created_at,updated_at)
						select ${extra},conversation_id,actor_id,role,text,execution_id,status,created_at,updated_at from platform.conversation_messages where message_id=${messageId}`;
					await tx`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,trace_id,request_id,status)
						select ${`conversation:supplement:${extra}`},scope_type,scope_id,operation,
						payload||jsonb_build_object('messageId',${extra}::text),trace_id,request_id,status
						from platform.outbox_items where id=${`conversation:supplement:${messageId}`}`;
				}
			});
			return executionId;
		}
		it.each(
			(["current", "legacy"] as const).flatMap((writer) =>
				(["switched", "disabled", "previously-unbound"] as const).map(
					(change) => ({ writer, change }),
				),
			),
		)(
			"keeps accepted provider authorization when requeueing a supplement ($writer / $change)",
			async ({ writer, change }) => {
				const work = await seed();
				const message = await seedSupplement(work);
				await client`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration)
    select agent_id,4,'source',now(),state->'verified'->'configuration' from platform.workload_reconciliations where agent_id='agent-dispatch' on conflict do nothing`;
				await client`insert into platform.external_services(id,model_endpoint_id,revision,active,verified,enabled_once)
    values('supplement-relay','endpoint-dispatch',2,${change === "disabled" ? null : 2},2,true)`;
				try {
					await client`insert into platform.external_service_versions(id,revision,url,credential) values('supplement-relay',1,'https://a.example','{}'),('supplement-relay',2,'https://b.example','{}')`;
					if (change !== "previously-unbound")
						await client`update platform.conversation_executions set external_service_id='supplement-relay',external_service_revision=1 where execution_id=${work.executionId}`;
					await client`update platform.conversation_executions set status='completed' where execution_id=${work.executionId}`;
					if (writer === "legacy") {
						await legacyQueueSupplement(work, message);
					} else {
						const { store, decision } = await claim(
							`conversation:supplement:${message}`,
						);
						try {
							if (decision.outcome !== "claimed")
								throw Error("Expected supplement claim");
							expect(
								await store.queueSupplement({ claim: decision.claim }),
							).toBe(true);
						} finally {
							await store.close();
						}
					}
					const [queued] =
						await client`select e.status,e.external_service_id,e.external_service_revision,e.relay_key_version,e.queued_supplement_message_id from platform.conversation_messages m join platform.conversation_executions e on e.execution_id=m.execution_id where m.message_id=${message} and e.execution_id<>${work.executionId}`;
					expect(queued).toMatchObject({
						status: "waiting",
						external_service_id:
							change === "previously-unbound" ? null : "supplement-relay",
						external_service_revision:
							change === "previously-unbound" ? null : 1,
						relay_key_version: "1",
						queued_supplement_message_id: message,
					});
				} finally {
					await client`truncate platform.external_services cascade`;
				}
			},
		);
		it.each(["active", "disabled", "wrong-scope", "ambiguous"] as const)(
			"validates legacy waiting admission at commit (%s)",
			async (scenario) => {
				const work = await seed();
				const message = await seedSupplement(work);
				await client`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration)
					select agent_id,4,'source',now(),state->'verified'->'configuration' from platform.workload_reconciliations where agent_id='agent-dispatch' on conflict do nothing`;
				await client`insert into platform.external_services(id,model_endpoint_id,revision,active,verified,enabled_once)
					values('legacy-guard','endpoint-dispatch',2,${scenario === "disabled" ? null : 2},2,true)`;
				try {
					await client`insert into platform.external_service_versions(id,revision,url,credential) values('legacy-guard',1,'https://a.example','{}'),('legacy-guard',2,'https://b.example','{}')`;
					await client`update platform.conversation_executions set status='completed',external_service_id='legacy-guard',external_service_revision=1 where execution_id=${work.executionId}`;
					if (scenario === "wrong-scope")
						await client`update platform.outbox_items set scope_id='another-conversation' where id=${`conversation:supplement:${message}`}`;
					const operation = legacyQueueSupplement(
						work,
						message,
						scenario === "active" || scenario === "disabled"
							? "ordinary"
							: scenario === "ambiguous"
								? "ambiguous"
								: "requeue",
					);
					if (scenario === "active") {
						const id = await operation;
						const [row] =
							await client`select external_service_revision,queued_supplement_message_id from platform.conversation_executions where execution_id=${id}`;
						expect(row).toEqual({
							external_service_revision: 2,
							queued_supplement_message_id: null,
						});
					} else {
						await expect(operation).rejects.toMatchObject({ code: "23514" });
						expect(
							await client`select execution_id from platform.conversation_executions where conversation_id=${work.conversationId} and execution_id<>${work.executionId}`,
						).toHaveLength(0);
						const [row] =
							await client`select execution_id from platform.conversation_messages where message_id=${message}`;
						expect(row?.execution_id).toBe(work.executionId);
					}
				} finally {
					await client`truncate platform.external_services cascade`;
				}
			},
		);
		it("settles a rejected in-flight supplement without opening another turn after /new", async () => {
			const work = await seed("conversation.turn.supplement.v1", {
				executionStatus: "completed",
				hostSessionRef: "host-session-existing",
			});
			await authorize(work);
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected a supplementary claim");
				await client`update platform.conversations set wecom_content_closed=true where id=${work.conversationId}`;
				expect(await store.queueSupplement({ claim: decision.claim })).toBe(
					true,
				);
				expect(await stateOf([work.messageId])).toMatchObject([
					{
						message_status: "failed",
						failure_code: "TASK_CANCELLED",
						execution_id: work.executionId,
					},
				]);
				expect(
					await client`select execution_id from platform.conversation_executions where conversation_id=${work.conversationId} and execution_id<>${work.executionId}`,
				).toEqual([]);
			} finally {
				await store.close();
			}
		});

		it("rejects supplementary queue fallback when Agent waiting capacity is full", async () => {
			const work = await seed("conversation.turn.supplement.v1", {
				executionStatus: "completed",
				hostSessionRef: "host-session-existing",
			});
			await authorize(work);
			await client`insert into platform.conversation_executions
				(execution_id,conversation_id,sandbox_id,agent_id,actor_id,principal_type,channel_id,turn_id,status,session_generation,delivery_fence,authorization_revision,task_wait_order,task_wait_deadline,created_at,updated_at)
				select 'agent-capacity-waiting',conversation_id,sandbox_id,agent_id,actor_id,principal_type,channel_id,'agent-capacity-turn','waiting',session_generation,0,authorization_revision,1,clock_timestamp()+interval '10 minutes',clock_timestamp(),clock_timestamp()
				from platform.conversation_executions where execution_id=${work.executionId}`;
			const { store, decision } = await claim(work.itemId);
			const limited = new PostgresConversationDispatchStoreV1({
				databaseUrl,
				maximumWaitingTasksPerAgent: 1,
			});
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				expect(await limited.queueSupplement({ claim: decision.claim })).toBe(
					true,
				);
				expect(await stateOf([work.messageId])).toMatchObject([
					{ message_status: "failed", failure_code: "QUEUE_FULL" },
				]);
			} finally {
				await Promise.all([store.close(), limited.close()]);
			}
		});
		it("converts the claimed supplement and the later pending ones of the same Execution in order", async () => {
			const work = await seed("conversation.turn.supplement.v1", {
				executionStatus: "completed",
				hostSessionRef: "host-session-existing",
			});
			await authorize(work);
			const later = await laterSupplement(work, "later");
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				await expect(
					store.queueSupplement({ claim: decision.claim }),
				).resolves.toBe(true);
				const rows = await stateOf([work.messageId, later]);
				expect(rows).toEqual([
					expect.objectContaining({
						message_status: "submitted",
						failure_code: null,
						execution_status: "waiting",
						deadline_minutes: 10,
						turn_available: "infinity",
						supplement_status: "succeeded",
						waiting_events: 1,
						authorizations: 1,
					}),
					expect.objectContaining({
						message_status: "submitted",
						execution_status: "waiting",
						turn_available: "infinity",
						supplement_status: "succeeded",
						waiting_events: 1,
						authorizations: 1,
					}),
				]);
				// 各自绑定新的等待 Execution，按补充指令的受理顺序排队；原 Execution 不变。
				expect(rows[0]?.execution_id).not.toBe(work.executionId);
				expect(rows[1]?.execution_id).not.toBe(rows[0]?.execution_id);
				expect(Number(rows[1]?.task_wait_order)).toBe(
					Number(rows[0]?.task_wait_order) + 1,
				);
				const [original] = await client`
					select status from platform.conversation_executions
					where execution_id = ${work.executionId}
				`;
				expect(original).toEqual({ status: "completed" });
			} finally {
				await store.close();
			}
		});

		it("fails the supplements beyond the queue capacity as delivery failures", async () => {
			const work = await seed("conversation.turn.supplement.v1", {
				executionStatus: "completed",
				hostSessionRef: "host-session-existing",
			});
			await authorize(work);
			const later = [
				await laterSupplement(work, "second"),
				await laterSupplement(work, "third"),
				await laterSupplement(work, "fourth"),
			];
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				await expect(
					store.queueSupplement({ claim: decision.claim }),
				).resolves.toBe(true);
				const rows = await client<
					{
						message_id: string;
						status: string;
						failure_code: string | null;
						outbox: string;
					}[]
				>`
					select message.message_id, message.status, message.failure_code,
						outbox.status as outbox
					from platform.conversation_messages message
					join platform.outbox_items outbox
						on outbox.id = 'conversation:supplement:' || message.message_id
					where message.message_id = any(${[work.messageId, ...later]}::text[])
					order by array_position(${[work.messageId, ...later]}::text[], message.message_id)
				`;
				expect(
					rows.map(({ status, failure_code, outbox }) => [
						status,
						failure_code,
						outbox,
					]),
				).toEqual([
					["submitted", null, "succeeded"],
					["submitted", null, "succeeded"],
					["submitted", null, "succeeded"],
					["failed", "QUEUE_FULL", "failed"],
				]);
			} finally {
				await store.close();
			}
		});

		it("fails the claimed supplement without queueing when its task authorization is no longer current", async () => {
			const work = await seed("conversation.turn.supplement.v1", {
				executionStatus: "processing",
				executionFence: 7,
				hostSessionRef: "host-session-existing",
			});
			await authorize(work);
			await client`update platform.task_authorization_records set revoked_at = now()
				where execution_id = ${work.executionId}`;
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				await expect(
					store.queueSupplement({ claim: decision.claim }),
				).resolves.toBe(true);
				const [state] = await client`
					select message.status, message.failure_code, message.execution_id,
						outbox.status as outbox
					from platform.conversation_messages message
					join platform.outbox_items outbox on outbox.id = ${work.itemId}
					where message.message_id = ${work.messageId}
				`;
				expect(state).toEqual({
					status: "failed",
					failure_code: "AUTHORIZATION_REVOKED",
					execution_id: work.executionId,
					outbox: "failed",
				});
			} finally {
				await store.close();
			}
		});
	});

	it("persists a supplementary delivery failure on its Message", async () => {
		const work = await seed("conversation.turn.supplement.v1", {
			executionStatus: "processing",
			executionFence: 7,
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await expect(
				store.finish({
					claim: decision.claim,
					status: "failed",
					transition: {},
					errorCode: "AUTHORIZATION_REVOKED",
				}),
			).resolves.toBe(true);
			const [state] = await client`
				select message.status as message_status,
					message.failure_code, outbox.status as outbox_status
				from platform.conversation_messages message
				join platform.outbox_items outbox on outbox.id = ${work.itemId}
				where message.message_id = ${work.messageId}
			`;
			expect(state).toEqual({
				message_status: "failed",
				failure_code: "AUTHORIZATION_REVOKED",
				outbox_status: "failed",
			});
		} finally {
			await store.close();
		}
	});

	it("publishes one Platform failure event when Worker finishes an Execution failure", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await expect(
				store.finish({
					claim: decision.claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_GRANT_INVALID",
				}),
			).resolves.toBe(true);
			const events = await client`
				select source, runtime_cursor, event_type, event_payload
				from platform.conversation_events
				where execution_id = ${work.executionId}
				order by sequence
			`;
			expect(events).toEqual([
				expect.objectContaining({
					source: "platform",
					runtime_cursor: null,
					event_type: "execution.status",
					event_payload: { type: "execution.status", status: "failed" },
				}),
			]);
		} finally {
			await store.close();
		}
	});

	it("publishes one Platform failure event when recovery is exhausted", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await expect(
				store.finish({
					claim: decision.claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_RECOVERY_TIMEOUT",
				}),
			).resolves.toBe(true);
			const events = await client<
				{
					source: string;
					runtime_cursor: string | null;
					event_payload: unknown;
					sequence: number;
					conversation_cursor: number;
				}[]
			>`
				select source, runtime_cursor, event_payload,
					sequence::int as sequence,
					conversation_cursor::int as conversation_cursor
				from platform.conversation_events
				where execution_id = ${work.executionId}
				order by sequence
			`;
			expect(events).toEqual([
				expect.objectContaining({
					source: "platform",
					runtime_cursor: null,
					event_payload: { type: "execution.status", status: "failed" },
				}),
			]);
			// The same transaction advances the Execution sequence and the
			// Conversation cursor (HLD §8.2).
			const [execution] = await client<
				{ status: string; last_event_sequence: number }[]
			>`
				select status, last_event_sequence::int as last_event_sequence
				from platform.conversation_executions
				where execution_id = ${work.executionId}
			`;
			expect(execution).toMatchObject({
				status: "failed",
				last_event_sequence: events[0]?.sequence,
			});
			const [conversation] = await client<
				{ last_conversation_cursor: number }[]
			>`
				select last_conversation_cursor::int as last_conversation_cursor
				from platform.conversations where id = ${work.conversationId}
			`;
			expect(conversation?.last_conversation_cursor).toBe(
				events[0]?.conversation_cursor,
			);
		} finally {
			await store.close();
		}
	});

	it("publishes one Platform unknown event when a retry leaves the Turn unverified and reuses it on replay", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		const snapshot = () => client`
			select source, runtime_cursor, event_payload
			from platform.conversation_events
			where execution_id = ${work.executionId}
			order by sequence
		`;
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			await expect(
				store.retry({
					claim: decision.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_ACCEPTANCE_UNKNOWN",
					transition: {
						executionStatus: "unknown",
						conversationStatus: "active",
					},
				}),
			).resolves.toBe(true);
			const committed = await snapshot();
			expect(committed).toEqual([
				expect.objectContaining({
					source: "platform",
					runtime_cursor: null,
					event_payload: { type: "execution.status", status: "unknown" },
				}),
			]);
			// The retry keeps the outbox open, so a later claim replays the same
			// unverified transition. It must reuse the durable event reference
			// instead of appending a second Platform event (HLD §8.2).
			const replay = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "worker-replay",
				leaseDurationMs: 30_000,
			});
			if (replay.outcome !== "claimed")
				throw new Error("Expected replay claim");
			expect(replay.claim.executionStatus).toBe("unknown");
			await expect(
				store.retry({
					claim: replay.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_ACCEPTANCE_UNKNOWN",
					transition: {
						executionStatus: "unknown",
						conversationStatus: "active",
					},
				}),
			).resolves.toBe(true);
			expect(await snapshot()).toEqual(committed);
			const [execution] =
				await client`select status from platform.conversation_executions where execution_id = ${work.executionId}`;
			expect(execution?.status).toBe("unknown");
		} finally {
			await store.close();
		}
	});

	it("does not append a Platform failure event when the Runtime terminal event is already persisted", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "host-session-existing",
		});
		const { store, decision } = await claim(work.itemId);
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const eventStore = createConversationEventUseCaseV1({ transaction });
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			const claim = decision.claim;
			await expect(
				eventStore.persist({
					schemaVersion: 1,
					conversationId: work.conversationId,
					executionId: work.executionId,
					sessionGeneration: claim.sessionGeneration,
					deliveryFence: claim.executionDeliveryFence,
					adapterEventKey: "runtime-terminal-failed",
					runtimeCursor: "terminal-cursor",
					occurredAt: "2026-09-15T00:00:00.000Z",
					event: { type: "execution.status", status: "failed" },
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					dispatchLease: {
						schemaVersion: 1,
						itemId: claim.itemId,
						leaseOwner: claim.leaseOwner,
						deliveryFence: claim.deliveryFence,
					},
				}),
			).resolves.toMatchObject({ outcome: "accepted" });
			// The Runtime terminal outcome stays authoritative. The Worker's own
			// failure write for the same status must reuse it, and any other
			// terminal status stays rejected by the transition guard.
			await expect(
				store.finish({
					claim,
					status: "failed",
					transition: {
						executionStatus: "failed",
						conversationStatus: "ready",
					},
					errorCode: "RUNTIME_GRANT_INVALID",
				}),
			).resolves.toBe(true);
			await expect(
				store.finish({
					claim,
					status: "failed",
					transition: { executionStatus: "unknown" },
					errorCode: "RUNTIME_RECOVERY_TIMEOUT",
				}),
			).resolves.toBe(false);
			const saved = await client`
				select source, runtime_cursor, event_payload
				from platform.conversation_events
				where execution_id = ${work.executionId}
				order by sequence
			`;
			expect(saved).toEqual([
				expect.objectContaining({
					source: "runtime",
					runtime_cursor: "terminal-cursor",
					event_payload: { type: "execution.status", status: "failed" },
				}),
			]);
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});

	it.each([
		["stale generation", { sessionGeneration: 2 }],
		["selection mismatch", { modelOptionId: "other-model-option" }],
		["raw native field", { nativeSessionId: "must-not-cross" }],
	])("rejects %s payloads without changing state", async (_case, extra) => {
		const work = await seed();
		const [row] = await client<{ payload: Record<string, unknown> }[]>`
			select payload from platform.outbox_items where id = ${work.itemId}
		`;
		await client`
			update platform.outbox_items
			set payload = ${client.json({ ...row?.payload, ...extra })}
			where id = ${work.itemId}
		`;
		const { store, decision } = await claim(work.itemId);
		try {
			expect(decision).toEqual({ outcome: "stale" });
			const state = await dispatchState(work);
			expect(state).toMatchObject({
				status: "pending",
				outbox_fence: 0,
				execution_status: "submitted",
				execution_fence: 0,
			});
		} finally {
			await store.close();
		}
	});

	it("rolls back outbox claiming when the Execution transition fails", async () => {
		const work = await seed();
		await client.unsafe(`
			create function platform.conversation_dispatch_failure()
			returns trigger language plpgsql as $$
			begin
				raise exception 'injected dispatch failure';
			end
			$$
		`);
		await client.unsafe(`
			create trigger conversation_dispatch_failure
			before update on platform.conversation_executions
			for each row execute function platform.conversation_dispatch_failure()
		`);
		const store = open();
		try {
			await expect(
				store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "worker-1",
					leaseDurationMs: 30_000,
				}),
			).rejects.toMatchObject({ code: "CONVERSATION_DISPATCH_STORE_ERROR" });
			const state = await dispatchState(work);
			expect(state).toMatchObject({
				status: "pending",
				outbox_fence: 0,
				execution_status: "submitted",
				execution_fence: 0,
			});
		} finally {
			await store.close();
		}
	});
});

const isolationAuthorization: ConversationDispatchAuthorizationPortV1 = {
	async authorize({ claim }) {
		return {
			outcome: "allowed",
			authority: {
				schemaVersion: 1,
				agentId: claim.agentId,
				actorId: claim.actorId,
				channelId: claim.channelId,
				conversationId: claim.conversationId,
				executionId: claim.executionId,
				turnId: claim.turnId,
				sessionGeneration: claim.sessionGeneration,
				authorizationRevision: claim.authorizationRevision,
				runtimeGrant: {},
			},
		};
	},
};
async function seedIsolation(hostSessionRef: string | null = "original-host") {
	const work = await seed("conversation.turn.submit.v1", {
		executionStatus: "unknown",
		hostSessionRef,
	});
	const boundary = {
		schemaVersion: 1,
		principal: { kind: "user", id: "actor-dispatch" },
		agentId: "agent-dispatch",
		channelId: "web",
		identityRevision: "identity-original",
		agentAuthorizationRevision: "authorization-dispatch",
		accessSources: [{ kind: "organization", organizationId: "original-team" }],
	};
	await client`insert into platform.task_authorization_records (id, execution_id, boundary) values (${`authorization-${work.executionId}`}, ${work.executionId}, ${client.json(boundary)})`;
	return work;
}
async function isolationState(work: Awaited<ReturnType<typeof seed>>) {
	const [state] = await client`
    select c.status, c.session_generation::int as generation, c.host_session_ref,
      e.status as execution_status, t.status as isolation_status, t.operation_id, t.control_record_id
    from platform.conversations c join platform.conversation_executions e on e.conversation_id = c.id
    left join platform.conversation_generation_tombstones t on t.conversation_id = c.id
    where c.id = ${work.conversationId} and e.execution_id = ${work.executionId}
  `;
	return state;
}
function isolationHost(
	work: Awaited<ReturnType<typeof seed>>,
	overrides: Partial<ConversationRuntimeHostPortV1> = {},
): ConversationRuntimeHostPortV1 {
	return {
		async dispatch() {
			throw new Error("Must never resubmit an isolated Turn");
		},
		async recoverStatus() {
			throw new Error("Unexpected legacy recovery");
		},
		async recoverOriginalStatus() {
			return {
				schemaVersion: 2,
				hostSessionRef: "original-host",
				executionId: work.executionId,
				outcome: "recovery_failed",
				code: "RUNTIME_SESSION_RECOVERY_FAILED",
			};
		},
		async cancelGeneration() {
			return {
				schemaVersion: 2,
				hostSessionRef: "original-host",
				operationId: `generation:${work.conversationId}:1`,
				result: { outcome: "accepted", status: "cancelled" },
			};
		},
		async *events() {},
		async *drainGenerationEvents() {},
		...overrides,
	};
}

describe("durable generation isolation in the existing dispatch loop", () => {
	it.each([1, 2])(
		"retries a committed isolation cursor after %i undelivered ACKs before confirming an empty drain",
		async (failures) => {
			const work = await seedIsolation();
			const store = open();
			const transaction = new PostgresConversationEventTransactionV1({
				databaseUrl,
			});
			const events = createConversationEventUseCaseV1({ transaction });
			let attempts = 0;
			let submitted = 0;
			let watermark: string | null = null;
			const drainCursors: (string | null)[] = [];
			const readCursor = async () => {
				const [row] =
					await client`select last_runtime_cursor from platform.conversation_executions where execution_id = ${work.executionId}`;
				return row?.last_runtime_cursor as string | null;
			};
			const eventSnapshot = async () => ({
				events:
					await client`select * from platform.conversation_events where execution_id = ${work.executionId} order by sequence`,
				audits:
					await client`select * from platform.conversation_audit_events where execution_id = ${work.executionId}`,
				cursor: await readCursor(),
			});
			const runtimeHost = isolationHost(work, {
				async dispatch() {
					submitted++;
					throw new Error("Unexpected Turn submission");
				},
				async *drainGenerationEvents() {
					// Match the real Worker: resume strictly after the persisted DB cursor.
					const cursor = await readCursor();
					drainCursors.push(cursor);
					if (cursor === "last-cursor") return;
					yield {
						schemaVersion: 1,
						type: "text",
						executionId: work.executionId,
						adapterEventKey: "last-output",
						cursor: "last-cursor",
						occurredAt: "2026-09-15T00:00:00.000Z",
						payload: { delta: "original" },
					};
				},
				async acknowledge(request) {
					expect(await readCursor()).toBe(request.confirmedCursor);
					expect(request).toMatchObject({
						executionId: work.executionId,
						sessionGeneration: 1,
						hostSessionRef: "original-host",
					});
					attempts++;
					if (attempts <= failures)
						throw new Error("ACK not delivered to Runtime");
					watermark = request.confirmedCursor;
				},
			});
			const useCase = createConversationDispatchUseCaseV1(
				{ store, authorization: isolationAuthorization, runtimeHost, events },
				{ retryDelayMs: 0 },
			);
			const command = {
				schemaVersion: 1 as const,
				itemId: work.itemId,
				workerId: "worker",
			};
			try {
				expect(await useCase.dispatch(command)).toMatchObject({
					outcome: "retry",
				});
				expect(await useCase.dispatch(command)).toMatchObject({
					outcome: "retry",
				});
				const committed = await eventSnapshot();
				expect(committed.events).toHaveLength(1);
				expect(committed.cursor).toBe("last-cursor");
				expect(watermark).toBeNull();
				for (let failure = 1; failure < failures; failure++) {
					expect(await useCase.dispatch(command)).toMatchObject({
						outcome: "retry",
					});
					expect(await isolationState(work)).toMatchObject({
						generation: 1,
						isolation_status: "pending",
					});
					expect(await eventSnapshot()).toEqual(committed);
					expect(watermark).toBeNull();
				}
				expect(await useCase.dispatch(command)).toMatchObject({
					outcome: "accepted",
				});
				expect(watermark).toBe("last-cursor");
				expect(attempts).toBe(failures + 1);
				expect(drainCursors).toEqual([null, "last-cursor"]);
				const confirmed = await eventSnapshot();
				expect(confirmed).toMatchObject({
					cursor: "last-cursor",
					audits: committed.audits,
					events: [
						...committed.events,
						expect.objectContaining({
							source: "platform",
							event_type: "execution.status",
							event_payload: { type: "execution.status", status: "failed" },
						}),
					],
				});
				expect(await isolationState(work)).toMatchObject({
					generation: 2,
					isolation_status: "confirmed",
				});
				const [audit] =
					await client`select count(*)::int as count from platform.audit_events where target_id = ${work.conversationId} and action = 'conversation.generation.isolation.confirmed'`;
				expect(audit?.count).toBe(1);
				expect(submitted).toBe(0);
			} finally {
				await Promise.all([store.close(), transaction.close()]);
			}
		},
	);

	it("recovers the original opaque ref atomically, retries the same barrier after lost ACK and archives events before confirming", async () => {
		const work = await seedIsolation(null);
		const store = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		const operations: string[] = [];
		let lostAck = true;
		let submitted = 0;
		const runtimeHost = isolationHost(work, {
			async dispatch() {
				submitted += 1;
				throw new Error("Unexpected submit");
			},
			async cancelGeneration() {
				operations.push(`generation:${work.conversationId}:1`);
				if (lostAck) {
					lostAck = false;
					throw new ConversationRuntimeHostError("RUNTIME_UNAVAILABLE", true);
				}
				return {
					schemaVersion: 2,
					hostSessionRef: "original-host",
					operationId: operations[0] ?? "",
					result: { outcome: "accepted", status: "cancelled" },
				};
			},
			async *drainGenerationEvents() {
				yield {
					schemaVersion: 1,
					type: "text",
					executionId: work.executionId,
					adapterEventKey: "original-text",
					cursor: "cursor-1",
					occurredAt: "2026-09-15T00:00:00.000Z",
					payload: { delta: "already produced original output" },
				};
			},
		});
		const useCase = createConversationDispatchUseCaseV1(
			{ store, authorization: isolationAuthorization, runtimeHost, events },
			{ retryDelayMs: 0 },
		);
		const command = {
			schemaVersion: 1 as const,
			itemId: work.itemId,
			workerId: "worker-recover",
		};
		try {
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "retry",
				retryScheduled: true,
			});
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				host_session_ref: "original-host",
				execution_status: "unknown",
				isolation_status: "pending",
			});
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "retry",
				retryScheduled: true,
			});
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				isolation_status: "pending",
			});
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "accepted",
			});
			expect(await isolationState(work)).toMatchObject({
				generation: 2,
				status: "unavailable",
				execution_status: "failed",
				isolation_status: "confirmed",
				host_session_ref: "original-host",
			});
			expect(operations).toHaveLength(2);
			expect(new Set(operations).size).toBe(1);
			expect(submitted).toBe(0);
			const saved =
				await client`select adapter_event_key, event_payload from platform.conversation_events where execution_id = ${work.executionId} order by sequence`;
			expect(saved).toHaveLength(2);
			expect(saved[0]?.adapter_event_key).toBe("original-text");
			expect(saved[1]?.event_payload).toEqual({
				type: "execution.status",
				status: "failed",
			});
			expect(
				await events.persist({
					schemaVersion: 1,
					conversationId: work.conversationId,
					executionId: work.executionId,
					sessionGeneration: 1,
					deliveryFence: 1,
					adapterEventKey: "original-text",
					runtimeCursor: "cursor-1",
					occurredAt: "2026-09-15T00:00:00.000Z",
					event: {
						type: "text.delta",
						text: "already produced original output",
					},
				}),
			).toMatchObject({ outcome: "replayed" });
			expect(
				await events.persist({
					schemaVersion: 1,
					conversationId: work.conversationId,
					executionId: work.executionId,
					sessionGeneration: 1,
					deliveryFence: 3,
					adapterEventKey: "late-text",
					runtimeCursor: "cursor-2",
					occurredAt: "2026-09-15T00:00:01.000Z",
					event: { type: "text.delta", text: "late" },
				}),
			).toMatchObject({ outcome: "stale" });
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});

	it.each([
		"unknown",
		"unavailable",
		"rpc_failure",
		"recovery-code-without-ref",
	] as const)(
		"does not isolate an ordinary %s recovery result",
		async (mode) => {
			const work = await seedIsolation(
				mode === "recovery-code-without-ref" ? null : "original-host",
			);
			const store = open();
			const runtimeHost = isolationHost(work, {
				async recoverOriginalStatus() {
					if (mode === "recovery-code-without-ref")
						throw new ConversationRuntimeHostError(
							"RUNTIME_SESSION_RECOVERY_FAILED",
							false,
						);
					if (mode === "rpc_failure")
						throw new ConversationRuntimeHostError("RUNTIME_UNAVAILABLE", true);
					return {
						schemaVersion: 2,
						outcome: "found",
						executionId: work.executionId,
						hostSessionRef: "original-host",
						status: mode,
					};
				},
			});
			try {
				await createConversationDispatchUseCaseV1(
					{
						store,
						authorization: isolationAuthorization,
						runtimeHost,
						events: {
							async persist() {
								throw new Error("No events");
							},
						},
					},
					{ retryDelayMs: 0 },
				).dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "worker",
				});
				expect(await isolationState(work)).toMatchObject({
					generation: 1,
					isolation_status: null,
				});
			} finally {
				await store.close();
			}
		},
	);

	it("keeps isolation pending when the barrier receipt is not terminal or event acknowledgement is lost", async () => {
		const work = await seedIsolation();
		const store = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		let terminalAck = false;
		let lostEventAck = true;
		const runtimeHost = isolationHost(work, {
			async cancelGeneration() {
				return {
					schemaVersion: 2,
					hostSessionRef: "original-host",
					operationId: `generation:${work.conversationId}:1`,
					result: {
						outcome: "accepted",
						status: terminalAck ? "cancelled" : "running",
					},
				};
			},
			async *drainGenerationEvents() {
				yield {
					schemaVersion: 1,
					type: "text",
					executionId: work.executionId,
					adapterEventKey: "last-output",
					cursor: "last-cursor",
					occurredAt: "2026-09-15T00:00:00.000Z",
					payload: { delta: "original" },
				};
			},
			async acknowledge() {
				if (lostEventAck) {
					lostEventAck = false;
					throw new Error("ACK lost after commit");
				}
			},
		});
		const useCase = createConversationDispatchUseCaseV1(
			{ store, authorization: isolationAuthorization, runtimeHost, events },
			{ retryDelayMs: 0 },
		);
		const command = {
			schemaVersion: 1 as const,
			itemId: work.itemId,
			workerId: "worker",
		};
		try {
			await useCase.dispatch(command);
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "retry",
			});
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				isolation_status: "pending",
			});
			terminalAck = true;
			await client.unsafe(
				"create function platform.conversation_dispatch_failure() returns trigger language plpgsql as $$ begin if NEW.last_event_sequence > OLD.last_event_sequence then raise exception 'injected event transaction failure'; end if; return NEW; end $$",
			);
			await client.unsafe(
				"create trigger conversation_dispatch_failure before update on platform.conversation_executions for each row execute function platform.conversation_dispatch_failure()",
			);
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "retry",
			});
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				isolation_status: "pending",
			});
			expect(
				await client`select * from platform.conversation_events where execution_id = ${work.executionId}`,
			).toHaveLength(0);
			await client.unsafe(
				"drop trigger conversation_dispatch_failure on platform.conversation_executions",
			);
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "retry",
			});
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				isolation_status: "pending",
			});
			expect(await useCase.dispatch(command)).toMatchObject({
				outcome: "accepted",
			});
			expect(
				await client`select * from platform.conversation_events where execution_id = ${work.executionId}`,
			).toHaveLength(2);
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});

	it("discovers a pending tombstone after the original execution and outbox complete and retains Agent occupancy until confirmation", async () => {
		await seedCapacityAgent("agent-dispatch", 1);
		const work = await seedIsolation();
		const other = await seed();
		const eventTransaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const eventStore = createConversationEventUseCaseV1({
			transaction: eventTransaction,
		});
		const first = await claim(work.itemId);
		const second = await claim(other.itemId, "other-worker");
		try {
			if (
				first.decision.outcome !== "claimed" ||
				second.decision.outcome !== "claimed"
			)
				throw new Error("Expected claims");
			const original = first.decision.claim;
			expect(
				await first.store.beginGenerationIsolation({
					claim: original,
					hostSessionRef: "original-host",
					failureCode: "RUNTIME_SESSION_RECOVERY_FAILED",
				}),
			).toBe(true);
			expect(
				await eventStore.persist({
					schemaVersion: 1,
					conversationId: work.conversationId,
					executionId: work.executionId,
					sessionGeneration: 1,
					deliveryFence: original.executionDeliveryFence,
					adapterEventKey: "completed-before-barrier",
					runtimeCursor: "terminal-cursor",
					occurredAt: "2026-09-15T00:00:00.000Z",
					event: { type: "execution.status", status: "completed" },
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
					dispatchLease: {
						schemaVersion: 1,
						itemId: original.itemId,
						leaseOwner: original.leaseOwner,
						deliveryFence: original.deliveryFence,
					},
				}),
			).toMatchObject({ outcome: "accepted" });
			expect(
				await first.store.finish({
					claim: original,
					status: "succeeded",
					transition: {},
				}),
			).toBe(true);
			expect(
				(await first.store.findDispatchable({ limit: 20 })).map(
					(row) => row.itemId,
				),
			).toContain(work.itemId);
			expect(
				await second.store.prepareRuntimeDispatch({
					claim: second.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe("capacity_wait");
			const next = await first.store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "takeover",
				leaseDurationMs: 30_000,
			});
			if (next.outcome !== "claimed")
				throw new Error("Expected isolation claim");
			expect(next.claim.generationIsolation).toMatchObject({
				operationId: `generation:${work.conversationId}:1`,
			});
			expect(
				await first.store.confirmGenerationIsolation({
					claim: next.claim,
					operationId: `generation:${work.conversationId}:1`,
					hostSessionRef: "original-host",
				}),
			).toBe(true);
			expect(await isolationState(work)).toMatchObject({
				generation: 2,
				execution_status: "completed",
				isolation_status: "confirmed",
			});
			expect(
				await second.store.prepareRuntimeDispatch({
					claim: second.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
		} finally {
			await Promise.all([
				first.store.close(),
				second.store.close(),
				eventTransaction.close(),
			]);
		}
	});

	it("survives restart and two Workers with the same tombstone and rolls back every confirmation write when audit fails", async () => {
		const work = await seedIsolation();
		const resourceItemId = `conversation:sandbox:${work.conversationId}:1`;
		await client`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id, status, lease_owner, lease_expires_at)
			values (${resourceItemId}, 'conversation', ${work.conversationId}, 'conversation.sandbox.reconcile.v1',
			${client.json({ schemaVersion: 1, conversationId: work.conversationId, sessionGeneration: 1 })}, 'resource-trace', 'resource-request',
			'processing', 'old-resource-worker', clock_timestamp() + interval '1 minute')`;
		const resourceState = async () => ({
			allocation: (
				await client`select sandbox_id, workspace_scope, session_generation::int as generation,
				resource_fence::int as fence, status, resource_policy, resource_observation
				from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`
			)[0],
			outbox: (
				await client`select status, lease_owner, lease_expires_at from platform.outbox_items where id = ${resourceItemId}`
			)[0],
		});
		const resourceBefore = await resourceState();
		const supplement = await seedSupplement(work);
		await seedStop(work);
		const first = await claim(work.itemId, "first");
		if (first.decision.outcome !== "claimed") throw new Error("Expected claim");
		const old = first.decision.claim;
		await first.store.beginGenerationIsolation({
			claim: old,
			hostSessionRef: "original-host",
			failureCode: "RUNTIME_SESSION_RECOVERY_FAILED",
		});
		await first.store.close();
		await client`update platform.outbox_items set lease_expires_at = clock_timestamp() - interval '1 second' where id = ${work.itemId}`;
		const stores = [open(), open()];
		try {
			const claims = await Promise.all(
				stores.map((store, i) =>
					store.claim({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: `second-${i}`,
						leaseDurationMs: 30_000,
					}),
				),
			);
			expect(
				claims.filter((result) => result.outcome === "claimed"),
			).toHaveLength(1);
			const winning = claims.findIndex(
				(result) => result.outcome === "claimed",
			);
			const result = claims[winning];
			const store = stores[winning];
			if (!store || result?.outcome !== "claimed")
				throw new Error("Expected winning claim");
			const confirmation = {
				claim: result.claim,
				operationId: `generation:${work.conversationId}:1`,
				hostSessionRef: "original-host",
			};
			expect(
				await store.confirmGenerationIsolation({ ...confirmation, claim: old }),
			).toBe(false);
			await client.unsafe(
				"create function platform.isolation_confirmation_failure() returns trigger language plpgsql as $$ begin if NEW.action = 'conversation.generation.isolation.confirmed' then raise exception 'injected confirmation failure'; end if; return NEW; end $$",
			);
			await client.unsafe(
				"create trigger isolation_confirmation_failure before insert on platform.audit_events for each row execute function platform.isolation_confirmation_failure()",
			);
			await expect(
				store.confirmGenerationIsolation(confirmation),
			).rejects.toThrow();
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				isolation_status: "pending",
				execution_status: "unknown",
			});
			expect(await resourceState()).toEqual(resourceBefore);
			expect(
				(
					await client`select status from platform.conversation_messages where message_id = ${supplement}`
				)[0]?.status,
			).toBe("submitted");
			await client.unsafe(
				"drop trigger isolation_confirmation_failure on platform.audit_events",
			);
			expect(await store.confirmGenerationIsolation(confirmation)).toBe(true);
			expect(await resourceState()).toEqual({
				allocation: {
					...resourceBefore.allocation,
					generation: 2,
					fence: Number(resourceBefore.allocation?.fence) + 1,
					status: "unavailable",
				},
				outbox: { status: "failed", lease_owner: null, lease_expires_at: null },
			});
			const [retiredResourceIntent] =
				await client`select payload from platform.outbox_items where id = ${resourceItemId}`;
			expect(retiredResourceIntent?.payload.sourceSnapshot).toMatchObject({
				sandbox: {
					sandboxId: resourceBefore.allocation?.sandbox_id,
					sessionId: work.conversationId,
					generation: 1,
				},
				resourceFence: Number(resourceBefore.allocation?.fence),
				policy: resourceBefore.allocation?.resource_policy,
				observation: resourceBefore.allocation?.resource_observation,
			});
			const resourceAfter = await resourceState();
			expect(await store.confirmGenerationIsolation(confirmation)).toBe(false);
			expect(await resourceState()).toEqual(resourceAfter);
			expect(await isolationState(work)).toMatchObject({
				generation: 2,
				isolation_status: "confirmed",
				execution_status: "failed",
			});
			expect(
				(
					await client`select status from platform.conversation_messages where message_id = ${supplement}`
				)[0]?.status,
			).toBe("failed");
			expect(
				await client`select * from platform.conversation_generation_tombstones where conversation_id = ${work.conversationId}`,
			).toHaveLength(1);
		} finally {
			await Promise.all(stores.map((store) => store.close()));
		}
	});
});

describe("generation isolation admission and proof boundaries", () => {
	it("denies new user commands and a previously claimed supplement while preserving the old event generation", async () => {
		const work = await seedIsolation();
		const supplement = await seedSupplement(work);
		const original = await claim(work.itemId);
		const append = await claim(
			`conversation:supplement:${supplement}`,
			"append-worker",
		);
		const transaction = new PostgresConversationExecutionTransactionV1({
			databaseUrl,
		});
		const api = createConversationExecutionUseCaseV1({
			transaction,
			authorization: {
				async authorize() {
					return {
						outcome: "allowed",
						authority: {
							schemaVersion: 1,
							actorId: "actor-dispatch",
							agentId: "agent-dispatch",
							channelId: "web",
							authorizationRevision: "authorization-dispatch",
							supportsSupplementaryInstruction: true,
						},
					};
				},
			},
		});
		try {
			if (
				original.decision.outcome !== "claimed" ||
				append.decision.outcome !== "claimed"
			)
				throw new Error("Expected claims");
			await original.store.beginGenerationIsolation({
				claim: original.decision.claim,
				hostSessionRef: "original-host",
				failureCode: "RUNTIME_SESSION_RECOVERY_FAILED",
			});
			expect(
				await append.store.prepareRuntimeDispatch({
					claim: append.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(false);
			expect(
				await api.accept({
					schemaVersion: 1,
					command: "message",
					conversationId: work.conversationId,
					text: "new business",
					idempotencyKey: "new-business",
					requestId: "new-request",
					traceId: "new-trace",
				}),
			).toMatchObject({ outcome: "denied" });
			expect(
				await api.regenerate({
					schemaVersion: 1,
					command: "regenerate",
					conversationId: work.conversationId,
					sourceMessageId: work.messageId,
					idempotencyKey: "new-regenerate",
					requestId: "new-request",
					traceId: "new-trace",
				}),
			).toMatchObject({ outcome: "denied" });
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				execution_status: "unknown",
				isolation_status: "pending",
			});
		} finally {
			await Promise.all([
				original.store.close(),
				append.store.close(),
				transaction.close(),
			]);
		}
	});

	it("rejects another original subject and mismatched Host reference before writing an isolation intent", async () => {
		const work = await seedIsolation();
		const current = await claim(work.itemId);
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			const input = {
				claim: current.decision.claim,
				hostSessionRef: "original-host",
				failureCode: "RUNTIME_SESSION_RECOVERY_FAILED" as const,
			};
			expect(
				await current.store.beginGenerationIsolation({
					...input,
					claim: { ...input.claim, actorId: "new-owner" },
				}),
			).toBe(false);
			expect(
				await current.store.beginGenerationIsolation({
					...input,
					hostSessionRef: "other-host",
				}),
			).toBe(false);
			await client`update platform.task_authorization_records set boundary = jsonb_set(boundary, '{principal,id}', '"new-owner"') where execution_id = ${work.executionId}`;
			await expect(
				current.store.beginGenerationIsolation(input),
			).rejects.toThrow();
			expect(await isolationState(work)).toMatchObject({
				generation: 1,
				isolation_status: null,
			});
		} finally {
			await current.store.close();
		}
	});

	it.each([
		"unknown",
		"rejected",
		"foreign-operation",
		"foreign-session",
	] as const)(
		"retains the original generation for an unconfirmed %s barrier",
		async (mode) => {
			const work = await seedIsolation();
			const store = open();
			const runtimeHost = isolationHost(work, {
				async cancelGeneration() {
					return {
						schemaVersion: 2,
						hostSessionRef:
							mode === "foreign-session" ? "other-host" : "original-host",
						operationId:
							mode === "foreign-operation"
								? "other-operation"
								: `generation:${work.conversationId}:1`,
						result:
							mode === "unknown"
								? {
										outcome: "unknown",
										code: "RUNTIME_ACCEPTANCE_UNKNOWN",
										message:
											"Runtime command acceptance could not be confirmed",
									}
								: mode === "rejected"
									? {
											outcome: "rejected",
											code: "RUNTIME_TURN_NOT_ACTIVE",
											message: "Runtime turn is no longer active",
											retryable: false,
										}
									: { outcome: "accepted", status: "cancelled" },
					};
				},
			});
			const useCase = createConversationDispatchUseCaseV1(
				{
					store,
					authorization: isolationAuthorization,
					runtimeHost,
					events: {
						async persist() {
							throw new Error("No events expected");
						},
					},
				},
				{ retryDelayMs: 0 },
			);
			try {
				const command = {
					schemaVersion: 1 as const,
					itemId: work.itemId,
					workerId: "worker",
				};
				await useCase.dispatch(command);
				expect(await useCase.dispatch(command)).toMatchObject({
					outcome: "retry",
					retryScheduled: true,
				});
				expect(await isolationState(work)).toMatchObject({
					generation: 1,
					isolation_status: "pending",
					execution_status: "unknown",
				});
			} finally {
				await store.close();
			}
		},
	);
});

it("rolls back a recovered Host reference with the isolation intent when control audit cannot commit", async () => {
	const work = await seedIsolation(null);
	const current = await claim(work.itemId);
	try {
		if (current.decision.outcome !== "claimed")
			throw new Error("Expected claim");
		await client.unsafe(
			"create function platform.isolation_confirmation_failure() returns trigger language plpgsql as $$ begin if NEW.action = 'conversation.generation.isolation.started' then raise exception 'injected intent audit failure'; end if; return NEW; end $$",
		);
		await client.unsafe(
			"create trigger isolation_confirmation_failure before insert on platform.audit_events for each row execute function platform.isolation_confirmation_failure()",
		);
		const input = {
			claim: current.decision.claim,
			hostSessionRef: "original-host",
			failureCode: "RUNTIME_SESSION_RECOVERY_FAILED" as const,
		};
		await expect(
			current.store.beginGenerationIsolation(input),
		).rejects.toThrow();
		expect(await isolationState(work)).toMatchObject({
			generation: 1,
			isolation_status: null,
			host_session_ref: null,
			execution_status: "unknown",
		});
		await client.unsafe(
			"drop trigger isolation_confirmation_failure on platform.audit_events",
		);
		expect(await current.store.beginGenerationIsolation(input)).toBe(true);
		expect(await isolationState(work)).toMatchObject({
			generation: 1,
			isolation_status: "pending",
			host_session_ref: "original-host",
		});
	} finally {
		await current.store.close();
	}
});

describe("PostgreSQL terminal outbox event recovery", () => {
	it.each([
		"none",
		"terminal-commit",
		"terminal-ack",
		"metadata-before-commit",
		"metadata-commit",
		"metadata-ack",
	])(
		"keeps original terminal state and commits/ACKs metadata once with %s fault",
		async (fault) => {
			const work = await seed();
			const authorizationRecordId = `authorization-${work.executionId}`;
			await client`insert into platform.task_authorization_records (id, execution_id, boundary)
				values (${authorizationRecordId}, ${work.executionId}, ${client.json({
					schemaVersion: 1,
					principal: { kind: "user", id: "actor-dispatch" },
					agentId: "agent-dispatch",
					channelId: "web",
					identityRevision: "identity-1",
					agentAuthorizationRevision: "authorization-dispatch",
					accessSources: [{ kind: "user", userId: "actor-dispatch" }],
				})}) on conflict (execution_id) do nothing`;
			await client`insert into platform.audit_events
				(id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
				values (${`acceptance-${work.executionId}`}, 'trace-original', 'user', 'actor-dispatch', 'task.authorization.accepted', 'execution',
					${work.executionId}, 'succeeded', 'request-original', 'agent-dispatch', ${client.json({ authorizationRecordId })})`;
			const store = open();
			const inner = new FakeConversationRuntimeHostV1();
			const runtimeHost: ConversationRuntimeHostPortV1 = inner;
			const event = (sequence: number) => ({
				schemaVersion: 1 as const,
				adapterEventKey: `event-${sequence}`,
				executionId: work.executionId,
				cursor: `cursor-${sequence}`,
				occurredAt: new Date(1_800_000_000_000 + sequence).toISOString(),
			});
			const intent = {
				kind: "tool",
				toolId: "connection.create_pr",
				operationRef: "tool",
				attemptRef: "attempt",
				phase: "intent",
			} as const;
			const started = {
				...intent,
				phase: "started",
				startedAt: event(2).occurredAt,
			} as const;
			const outcome = {
				...started,
				phase: "unknown",
				finishedAt: event(3).occurredAt,
				durationMs: 1,
			} as const;
			const operation = (
				sequence: number,
				payload: ConversationRuntimeOperationEventV2["payload"],
			): ConversationRuntimeOperationEventV2 => ({
				...event(sequence),
				schemaVersion: 2,
				type: "operation",
				payload,
			});
			const stream: ConversationRuntimeEvent[] = [
				operation(1, intent),
				operation(2, started),
				operation(3, outcome),
				{ ...event(4), type: "completed", payload: { status: "completed" } },
				operation(5, {
					...outcome,
					connection: {
						serviceRef: "connection",
						verification: "verified",
						callRef: "call",
					},
				}),
			];
			const requests: { deliveryFence: number; afterCursor?: string }[] = [];
			runtimeHost.events = async function* (request) {
				requests.push(request);
				const start = request.afterCursor
					? stream.findIndex((event) => event.cursor === request.afterCursor) +
						1
					: 0;
				for (const frame of stream.slice(start)) yield frame;
			};
			const eventTransaction = new PostgresConversationEventTransactionV1({
				databaseUrl,
			});
			const eventUseCase = createConversationEventUseCaseV1({
				transaction: eventTransaction,
			});
			const claims: ConversationDispatchClaimV1[] = [];
			let remaining =
				fault === "metadata-before-commit" || fault.endsWith("ack") ? 2 : 1;
			const acknowledgements: string[] = [];
			runtimeHost.acknowledge = async (request) => {
				const [persisted] =
					await client`select last_runtime_cursor from platform.conversation_executions where execution_id = ${work.executionId}`;
				expect(persisted?.last_runtime_cursor).toBe(request.confirmedCursor);
				expect(request.deliveryFence).toBe(1);
				if (
					fault.endsWith("ack") &&
					remaining > 0 &&
					request.confirmedCursor ===
						(fault.startsWith("terminal") ? "cursor-4" : "cursor-5")
				) {
					remaining--;
					throw new Error("injected acknowledgement loss");
				}
				acknowledgements.push(request.confirmedCursor);
				if (fault === "none" && request.confirmedCursor === "cursor-4")
					await client`update platform.conversations set status = 'active' where id = ${work.conversationId}`;
			};
			const useCase = createConversationDispatchUseCaseV1(
				{
					store,
					runtimeHost,
					authorization: {
						async authorize(input) {
							claims.push(input.claim);
							return isolationAuthorization.authorize(input);
						},
					},
					events: {
						async persist(command) {
							const target = fault.startsWith("terminal")
								? "cursor-4"
								: "cursor-5";
							if (
								fault.includes("commit") &&
								remaining > 0 &&
								command.runtimeCursor === target
							) {
								remaining--;
								if (fault !== "metadata-before-commit")
									await eventUseCase.persist(command);
								throw new Error("injected transaction response loss");
							}
							return eventUseCase.persist(command);
						},
					},
				},
				{ retryDelayMs: 0 },
			);
			const dispatch = () =>
				useCase.dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "worker",
				});
			try {
				await expect(dispatch()).resolves.toMatchObject({
					outcome: fault === "none" ? "accepted" : "retry",
					...(fault === "none" ? {} : { retryScheduled: true }),
				});
				expect(await dispatchState(work)).toMatchObject({
					status: fault === "none" ? "succeeded" : "retry_scheduled",
					execution_status: "completed",
					execution_fence: 1,
				});
				// #4266: only the original control drain remains after lifecycle stop.
				if (fault !== "none") {
					await client`update platform.session_sandbox_allocations set status='stopped', desired_state='stopped'
                    where conversation_id=${work.conversationId}`;
					await client`update platform.agent_applications set status='stopped', desired_state='stopped', service_availability=null
                    where agent_id='agent-dispatch'`;
					if (fault === "terminal-commit") await seedStop(work);
				}
				// Replaying a terminal journal must not need new Agent capacity or reset
				// the Conversation state now used by a subsequent Execution.
				await client`update platform.workload_reconciliations set state = state #- '{verified,executionCapacity}' #- '{candidate,executionCapacity}' where agent_id = 'agent-dispatch'`;
				if (fault !== "none")
					await client`update platform.conversations set status = 'active' where id = ${work.conversationId}`;
				for (
					let retry = 0;
					retry < 3 && (await dispatchState(work))?.status !== "succeeded";
					retry++
				) {
					expect(
						(await store.findDispatchable({ limit: 256 })).some(
							(item) => item.itemId === work.itemId,
						),
					).toBe(true);
					await dispatch();
				}
				expect(await dispatchState(work)).toMatchObject({
					status: "succeeded",
					execution_status: "completed",
					execution_fence: 1,
					outbox_fence: claims.length,
				});
				expect(
					claims
						.slice(1)
						.every(
							(claim) =>
								claim.executionDeliveryFence === 1 &&
								claim.runtimeTerminalEventSeen,
						),
				).toBe(true);
				expect(inner.sideEffectCount()).toBe(1);
				expect(acknowledgements.at(-1)).toBe("cursor-5");
				expect(requests.every((request) => request.deliveryFence === 1)).toBe(
					true,
				);
				const rows =
					await client`select event_type, event_payload, runtime_cursor from platform.conversation_events where execution_id = ${work.executionId} order by sequence`;
				expect(rows).toHaveLength(5);
				const query = new PostgresConversationQueryV1({ databaseUrl });
				try {
					const detail = await query.getExecution(
						{ actorId: "actor-dispatch", channelId: "web" },
						work.conversationId,
						work.executionId,
					);
					if (!detail) throw new Error("Expected original execution detail");
					expect(projectConversationExecutionV1(detail)).toMatchObject({
						status: "completed",
						finishedAt: new Date(event(4).occurredAt),
					});
				} finally {
					await query.close();
				}
				expect(rows[4]?.event_payload).toMatchObject({
					type: "execution.operation",
					fact: {
						...outcome,
						connection: { verification: "verified", callRef: "call" },
					},
				});
				const [conversation] =
					await client`select status from platform.conversations where id = ${work.conversationId}`;
				expect(conversation?.status).toBe("active");
				const stale = claims[0];
				if (!stale) throw new Error("Missing original claim");
				expect(
					await store.retry({
						claim: stale,
						retryDelayMs: 0,
						transition: {},
						errorCode: "OLD_WORKER",
					}),
				).toBe(false);
			} finally {
				await eventTransaction.close();
				await store.close();
			}
		},
	);
});

describe("authorized historical metadata rearm", () => {
	async function terminalHistory(
		originalStatus: "succeeded" | "failed" = "succeeded",
	) {
		const work = await seed();
		const authorizationRecordId = `authorization-${work.executionId}`;
		await client`insert into platform.task_authorization_records (id, execution_id, boundary) values (${authorizationRecordId}, ${work.executionId}, ${client.json(
			{
				schemaVersion: 1,
				principal: { kind: "user", id: "actor-dispatch" },
				agentId: "agent-dispatch",
				channelId: "web",
				identityRevision: "identity-1",
				agentAuthorizationRevision: "authorization-dispatch",
				accessSources: [{ kind: "user", userId: "actor-dispatch" }],
			},
		)}) on conflict (execution_id) do nothing`;
		await client`insert into platform.audit_events (id, trace_id, actor_type, actor_id, action, target_type, target_id, outcome, request_id, agent_id, details)
			values (${`acceptance-${work.executionId}`}, 'trace-original', 'user', 'actor-dispatch', 'task.authorization.accepted', 'execution', ${work.executionId}, 'succeeded', 'request-original', 'agent-dispatch', ${client.json({ authorizationRecordId })})`;
		const eventTransaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const transaction = new PostgresConversationExecutionTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({
			transaction: eventTransaction,
		});
		const store = open();
		const runtimeHost =
			new FakeConversationRuntimeHostV1() as ConversationRuntimeHostPortV1;
		const outcome = {
			kind: "tool",
			toolId: "connection.create_pr",
			operationRef: "tool",
			attemptRef: "attempt",
			phase: "unknown",
			startedAt: new Date(1_800_000_000_002).toISOString(),
			finishedAt: new Date(1_800_000_000_003).toISOString(),
			durationMs: 1,
			connection: {
				serviceRef: "connection",
				verification: "unverified",
				reason: "receipt_missing",
			},
		} as const;
		const operation = (
			n: number,
			payload: ConversationRuntimeOperationEventV2["payload"],
		): ConversationRuntimeOperationEventV2 => ({
			schemaVersion: 2,
			type: "operation",
			adapterEventKey: `event-${n}`,
			cursor: `cursor-${n}`,
			executionId: work.executionId,
			occurredAt: new Date(1_800_000_000_000 + n).toISOString(),
			payload,
		});
		const stream: ConversationRuntimeEvent[] = [
			operation(1, {
				kind: "tool",
				toolId: outcome.toolId,
				operationRef: "tool",
				attemptRef: "attempt",
				phase: "intent",
			}),
			operation(2, {
				kind: "tool",
				toolId: outcome.toolId,
				operationRef: "tool",
				attemptRef: "attempt",
				phase: "started",
				startedAt: outcome.startedAt,
			}),
			operation(3, outcome),
			{
				schemaVersion: 1,
				type: "completed",
				adapterEventKey: "event-4",
				cursor: "cursor-4",
				executionId: work.executionId,
				occurredAt: new Date(1_800_000_000_004).toISOString(),
				payload: { status: "completed" },
			},
		];
		const requests: { requestId: string; kind: string }[] = [];
		runtimeHost.events = async function* (request) {
			requests.push({ requestId: request.requestId, kind: "events" });
			const index = request.afterCursor
				? stream.findIndex((event) => event.cursor === request.afterCursor) + 1
				: 0;
			for (const event of stream.slice(index)) yield event;
		};
		let loseMetadataAck = false;
		runtimeHost.acknowledge = async (request) => {
			requests.push({ requestId: request.requestId, kind: "ack" });
			if (loseMetadataAck && request.confirmedCursor === "cursor-5") {
				loseMetadataAck = false;
				throw new Error("metadata ACK response lost");
			}
		};
		runtimeHost.recoverOriginalStatus = async (request) => {
			requests.push({ requestId: request.requestId, kind: "status" });
			return {
				schemaVersion: 2,
				hostSessionRef: request.hostSessionRef,
				executionId: request.executionId,
				outcome: "found",
				status: "completed",
			};
		};
		const dispatch = createConversationDispatchUseCaseV1(
			{ store, events, runtimeHost, authorization: isolationAuthorization },
			{ retryDelayMs: 0 },
		);
		const run = () =>
			dispatch.dispatch({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "worker",
			});
		expect(await run()).toMatchObject({ outcome: "accepted" });
		await client`update platform.outbox_items set status = ${originalStatus} where id = ${work.itemId}`;
		const authority = {
			schemaVersion: 1 as const,
			actorId: "actor-dispatch",
			agentId: "agent-dispatch",
			channelId: "web",
			authorizationRevision: "authorization-dispatch",
			supportsSupplementaryInstruction: true,
		};
		let pass = 0;
		const rearm = (patch: Partial<typeof authority> = {}) =>
			createConversationExecutionUseCaseV1(
				{
					transaction,
					authorization: {
						async authorize() {
							return {
								outcome: "allowed",
								authority: { ...authority, ...patch },
							};
						},
					},
				},
				{
					now: () => new Date(1_800_000_000_100 + pass),
					newId: () => `pass-${++pass}`,
				},
			).requestMetadataRecovery({
				schemaVersion: 1,
				conversationId: work.conversationId,
				executionId: work.executionId,
			});
		return {
			work,
			store,
			loseMetadataAck: () => {
				loseMetadataAck = true;
			},
			run,
			rearm,
			transaction,
			requests,
			stream,
			verified: operation(5, {
				...outcome,
				connection: {
					serviceRef: "connection",
					verification: "verified",
					callRef: "call",
				},
			}),
			close: async () => {
				await store.close();
				await transaction.close();
				await eventTransaction.close();
			},
		};
	}

	it.each(["succeeded", "failed"] as const)(
		"rearms an ended %s outbox once, retains the original task fence and active Conversation, and drains after restart",
		async (originalStatus) => {
			const h = await terminalHistory(originalStatus);
			try {
				await client`update platform.conversations set status = 'active', authorization_revision = 'new-business-revision' where id = ${h.work.conversationId}`;
				const before = await dispatchState(h.work);
				const [one, two] = await Promise.all([h.rearm(), h.rearm()]);
				expect([one.outcome, two.outcome].sort()).toEqual([
					"coalesced",
					"scheduled",
				]);
				const current = await claim(h.work.itemId);
				await current.store.close();
				expect(current.decision.outcome).toBe("claimed");
				if (current.decision.outcome !== "claimed")
					throw new Error("claim failed");
				const recoveryClaim = current.decision.claim;
				if (!recoveryClaim.metadataRecovery)
					throw new Error("missing metadata marker");
				expect(recoveryClaim.metadataRecovery).toEqual({
					id: "pass-1",
					requestedAt: 1_800_000_000_100,
					originalStatus,
				});
				expect(recoveryClaim.executionDeliveryFence).toBe(
					before?.execution_fence,
				);
				expect(recoveryClaim.deliveryFence).toBe(
					Number(before?.outbox_fence) + 1,
				);
				await expect(
					h.store.prepareRuntimeDispatch({
						claim: recoveryClaim,
						leaseDurationMs: 30_000,
					}),
				).rejects.toThrow();
				await expect(
					h.store.recordRuntimeResponse({
						claim: recoveryClaim,
						hostSessionRef: recoveryClaim.hostSessionRef ?? "missing",
						transition: {},
					}),
				).rejects.toThrow();
				await expect(
					h.store.finish({
						claim: recoveryClaim,
						status: "succeeded",
						transition: { conversationStatus: "ready" },
					}),
				).rejects.toThrow();
				expect(
					await h.store.readRuntimeState({
						claim: {
							...recoveryClaim,
							metadataRecovery: {
								...recoveryClaim.metadataRecovery,
								id: "old-pass",
							},
						},
					}),
				).toBeNull();
				expect(
					await h.store.retry({
						claim: recoveryClaim,
						retryDelayMs: 0,
						errorCode: "TRANSPORT_LOST",
						transition: {},
					}),
				).toBe(true);
				h.stream.push(h.verified);
				h.requests.length = 0;
				expect(await h.run()).toMatchObject({ outcome: "accepted" });
				expect(h.requests.map((request) => request.kind)).toEqual([
					"status",
					"ack",
					"events",
					"ack",
				]);
				expect(
					h.requests.every((request) => request.requestId === "pass-1"),
				).toBe(true);
				expect(await dispatchState(h.work)).toMatchObject({
					status: originalStatus,
					execution_status: "completed",
					execution_fence: before?.execution_fence,
				});
				const [conversation] =
					await client`select status, authorization_revision from platform.conversations where id = ${h.work.conversationId}`;
				expect(conversation).toMatchObject({
					status: "active",
					authorization_revision: "new-business-revision",
				});
				expect(await h.rearm()).toEqual({ outcome: "not_applicable" });
				expect(await h.rearm({ actorId: "other-user" })).toEqual({
					outcome: "denied",
				});
				expect(await h.rearm({ agentId: "other-agent" })).toEqual({
					outcome: "denied",
				});
				expect(await h.rearm({ channelId: "other-channel" })).toEqual({
					outcome: "denied",
				});
			} finally {
				await h.close();
			}
		},
	);
	it("keeps current business capacity independent and refuses generation confirmation until another Execution metadata outbox drains", async () => {
		const h = await terminalHistory();
		try {
			expect(await h.rearm()).toEqual({ outcome: "scheduled" });
			const original = await claim(h.work.itemId);
			await original.store.close();
			if (original.decision.outcome !== "claimed")
				throw new Error("metadata not claimed");
			const oldClaim = original.decision.claim;
			const hostSessionRef = oldClaim.hostSessionRef;
			if (!hostSessionRef) throw new Error("missing original Host");
			const executionId = "new-execution";
			const itemId = `conversation:turn:${executionId}`;
			await client`insert into platform.conversation_executions (execution_id, conversation_id, sandbox_id, agent_id, actor_id, channel_id, turn_id, status, session_generation, delivery_fence, authorization_revision, model_configuration_revision, model_option_id, reasoning_level, execution_source, relay_key_purpose, relay_key_subject_id, relay_key_id, relay_key_version, created_at, updated_at)
				select ${executionId}, conversation_id, sandbox_id, agent_id, actor_id, channel_id, 'new-turn', 'submitted', session_generation, 0, authorization_revision, model_configuration_revision, model_option_id, reasoning_level, execution_source, relay_key_purpose, relay_key_subject_id, relay_key_id, relay_key_version, now(), now() from platform.conversation_executions where execution_id = ${h.work.executionId}`;
			await client`insert into platform.conversation_messages (message_id, conversation_id, actor_id, role, text, execution_id, status, created_at, updated_at)
				values ('new-message', ${h.work.conversationId}, 'actor-dispatch', 'user', 'new task', ${executionId}, 'submitted', now(), now())`;
			await client`insert into platform.outbox_items (id, scope_type, scope_id, operation, payload, trace_id, request_id)
				select ${itemId}, scope_type, scope_id, operation, (payload - 'metadataRecovery') || ${client.json({ executionId, messageId: "new-message", turnId: "new-turn" })}, 'new-trace', 'new-request' from platform.outbox_items where id = ${h.work.itemId}`;
			await client`insert into platform.task_authorization_records (id, execution_id, boundary) select 'new-authorization', ${executionId}, boundary from platform.task_authorization_records where execution_id = ${h.work.executionId}`;
			await client`update platform.conversations set status = 'active' where id = ${h.work.conversationId}`;
			const business = await claim(itemId);
			await business.store.close();
			if (business.decision.outcome !== "claimed")
				throw new Error("business not claimed");
			const businessClaim = business.decision.claim;
			expect(
				await h.store.prepareRuntimeDispatch({
					claim: businessClaim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const [capacity] =
				await client`select count(*) filter (where status in ('processing', 'unknown'))::int as active from platform.conversation_executions where conversation_id = ${h.work.conversationId}`;
			expect(capacity?.active).toBe(1);
			expect(
				await h.store.beginGenerationIsolation({
					claim: { ...businessClaim, executionStatus: "unknown" },
					hostSessionRef: hostSessionRef,
					failureCode: "RUNTIME_SESSION_RECOVERY_FAILED",
				}),
			).toBe(true);
			expect(await h.rearm()).toEqual({ outcome: "not_applicable" });
			expect(await h.store.readRuntimeState({ claim: oldClaim })).toMatchObject(
				{
					metadataRecovery: oldClaim.metadataRecovery,
					generationIsolation: {
						operationId: `generation:${h.work.conversationId}:1`,
					},
				},
			);
			expect(
				await h.store.retry({
					claim: businessClaim,
					retryDelayMs: 0,
					errorCode: "GENERATION_BARRIER_UNCONFIRMED",
					transition: {},
				}),
			).toBe(true);
			const barrier = await claim(itemId);
			await barrier.store.close();
			if (barrier.decision.outcome !== "claimed")
				throw new Error("barrier not claimed");
			const barrierClaim = barrier.decision.claim;
			const isolation = barrierClaim.generationIsolation;
			if (!isolation) throw new Error("missing isolation");
			const confirm = () =>
				h.store.confirmGenerationIsolation({
					claim: barrierClaim,
					operationId: isolation.operationId,
					hostSessionRef: hostSessionRef,
				});
			expect(await confirm()).toBe(false);
			expect(
				await h.store.retry({
					claim: oldClaim,
					retryDelayMs: 0,
					errorCode: "ACK_LOST",
					transition: {},
				}),
			).toBe(true);
			const draining = await claim(h.work.itemId);
			await draining.store.close();
			if (draining.decision.outcome !== "claimed")
				throw new Error("metadata cannot drain during isolation");
			expect(draining.decision.claim.generationIsolation).toBeUndefined();
			expect(
				await h.store.readRuntimeState({ claim: draining.decision.claim }),
			).toMatchObject({
				generationIsolation: {
					operationId: isolation.operationId,
				},
			});
			expect(
				await h.store.retry({
					claim: draining.decision.claim,
					retryDelayMs: 0,
					errorCode: "REPLAY",
					transition: {},
				}),
			).toBe(true);
			h.stream.push(h.verified);
			expect(await h.run()).toMatchObject({ outcome: "accepted" });
			expect(await confirm()).toBe(true);
			expect(await h.store.readRuntimeState({ claim: oldClaim })).toBeNull();
			expect(await h.rearm()).toEqual({ outcome: "not_applicable" });
		} finally {
			await h.close();
		}
	});
	it("keeps the same pass through a committed metadata ACK loss and refuses stale business transitions", async () => {
		const h = await terminalHistory();
		try {
			await h.rearm();
			h.stream.push(h.verified);
			h.requests.length = 0;
			h.loseMetadataAck();
			expect(await h.run()).toMatchObject({
				outcome: "retry",
				retryScheduled: true,
			});
			const [before] =
				await client`select payload, status from platform.outbox_items where id = ${h.work.itemId}`;
			expect(before?.status).toBe("retry_scheduled");
			expect(await h.run()).toMatchObject({ outcome: "accepted" });
			expect(
				h.requests.every((request) => request.requestId === "pass-1"),
			).toBe(true);
			const [after] =
				await client`select payload from platform.outbox_items where id = ${h.work.itemId}`;
			expect(after?.payload).toEqual(before?.payload);
			const [count] =
				await client`select count(*)::int as value from platform.conversation_events where execution_id = ${h.work.executionId} and runtime_cursor = 'cursor-5'`;
			expect(count?.value).toBe(1);
		} finally {
			await h.close();
		}
	});

	it("ends a pass without new evidence, permits a later query, and rejects malformed persisted recovery metadata", async () => {
		const h = await terminalHistory();
		try {
			await h.rearm();
			expect(await h.run()).toMatchObject({ outcome: "accepted" });
			expect(await h.rearm()).toEqual({ outcome: "scheduled" });
			const [current] =
				await client`select payload from platform.outbox_items where id = ${h.work.itemId}`;
			expect(current?.payload.metadataRecovery.id).toBe("pass-2");
			await client`update platform.outbox_items set payload = jsonb_set(payload, '{metadataRecovery,unexpected}', 'true'::jsonb) where id = ${h.work.itemId}`;
			const invalid = await claim(h.work.itemId);
			await invalid.store.close();
			expect(invalid.decision).toEqual({ outcome: "stale" });
		} finally {
			await h.close();
		}
	});
});

/** Component fixture starts at the original accepted/claim stage; not HTTP acceptance proof. */
async function acceptedKeyWork(
	channel: "web" | "api:user" | "api:application",
) {
	const kind = channel === "api:application" ? "application" : "user";
	const source = channel === "web" ? "web" : "platform-api";
	const personal = channel === "web" || channel === "api:user";
	const purpose = personal ? "personal" : "agent-default";
	const subjectId = personal ? "actor-dispatch" : "agent-dispatch";
	const keyId = `accepted-key:${purpose}:${subjectId}`;
	await client`insert into platform.relay_key_subjects(purpose,subject_id,last_version,current_version)
	 values (${purpose},${subjectId},1,1) on conflict do nothing`;
	await client`insert into platform.relay_key_versions(purpose,subject_id,key_version,key_id,ciphertext)
		values (${purpose},${subjectId},1,${keyId},${client.json({ purpose, subjectId, keyId, keyVersion: 1 })}) on conflict do nothing`;
	const [persistedKey] = await client<{ key_id: string }[]>`
		select key_id from platform.relay_key_versions
		where purpose = ${purpose} and subject_id = ${subjectId} and key_version = 1
	`;
	if (!persistedKey) throw new Error("Expected accepted fixture relay key");
	const work = await seed("conversation.turn.submit.v1", { channel });
	await client`update platform.conversation_executions set
		execution_source=${source}, relay_key_purpose=${purpose}, relay_key_subject_id=${subjectId},
		relay_key_id=${persistedKey.key_id}, relay_key_version=1 where execution_id=${work.executionId}`;
	await client`insert into platform.task_authorization_records(id, execution_id, boundary)
  values (${`authorization-${work.executionId}`}, ${work.executionId}, ${client.json(
		{
			schemaVersion: 1,
			principal: { kind, id: "actor-dispatch" },
			agentId: "agent-dispatch",
			channelId: channel,
			identityRevision: "identity-dispatch",
			agentAuthorizationRevision: "authorization-dispatch",
			accessSources:
				channel === "web"
					? [{ kind: "user", userId: "actor-dispatch" }]
					: [{ kind: "api-use", useGrantRevision: "use-dispatch" }],
		},
	)}) on conflict (id) do nothing`;
	return work;
}

async function savedPreparationPins(executionId: string) {
	const [row] =
		await client`select status, runtime_submit_protocol, original_operation_digest,
  original_submit_host_session_ref from platform.conversation_executions where execution_id=${executionId}`;
	return row;
}

describe("accepted Task V4 preparation pins", () => {
	it.each([false, true])(
		"dispatches stop for accepted unknown execution before/after timeout (#3315, timedOut=%s)",
		async (timedOut) => {
			const work = await acceptedKeyWork("web");
			const first = await claim(work.itemId);
			const hostSessionRef = "accepted-unknown-host";
			try {
				if (first.decision.outcome !== "claimed")
					throw new Error("Expected claim");
				expect(
					await first.store.prepareRuntimeDispatch({
						claim: first.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(
					await first.store.recordRuntimeResponse({
						claim: first.decision.claim,
						hostSessionRef,
						originalOperationAccepted: true,
						transition: {
							executionStatus: "unknown",
							conversationStatus: "active",
						},
					}),
				).toBe(true);
				expect(
					await first.store.retry({
						claim: first.decision.claim,
						retryDelayMs: 60_000,
						errorCode: "RUNTIME_ACCEPTANCE_UNKNOWN",
						transition: {},
					}),
				).toBe(true);
			} finally {
				await first.store.close();
			}
			await seedStop(work);
			if (timedOut)
				await client`update platform.conversation_stops
				set confirmation_deadline=clock_timestamp()-interval '1 second'
				where execution_id=${work.executionId}`;
			const store = open();
			const sent: string[] = [];
			let nativeStatus: "unknown" | "cancelled" = "unknown";
			const runtimeHost: ConversationRuntimeHostPortV1 = {
				async recoverStatus() {
					throw new Error("Must read original scope");
				},
				async recoverOriginalStatus(request) {
					expect(request).toMatchObject({
						executionId: work.executionId,
						hostSessionRef,
					});
					return {
						schemaVersion: 2,
						outcome: "found",
						executionId: work.executionId,
						hostSessionRef,
						status: nativeStatus,
					};
				},
				async dispatch(request) {
					sent.push(request.operation);
					expect(request).toMatchObject({
						operation: "turn.stop",
						executionId: work.executionId,
						stopRequestId: work.stopRequestId,
						hostSessionRef,
					});
					return {
						schemaVersion: 1,
						operationId: work.stopRequestId,
						hostSessionRef,
						result: {
							outcome: "accepted",
							status: nativeStatus === "cancelled" ? "cancelled" : "running",
						},
					};
				},
				events() {
					throw new Error("Stop must not submit/read a new Turn");
				},
				async acknowledge() {
					throw new Error("No event ACK expected");
				},
			};
			const useCase = createConversationDispatchUseCaseV1(
				{
					store,
					authorization: isolationAuthorization,
					runtimeHost,
					events: {
						async persist() {
							throw new Error("No new model events");
						},
					},
				},
				{ retryDelayMs: 0 },
			);
			const command = {
				schemaVersion: 1 as const,
				itemId: `conversation:stop:${work.stopRequestId}`,
				workerId: "stop-regression",
			};
			try {
				await useCase.dispatch(command);
				expect(sent).toEqual(["turn.stop"]);
				const [pending] =
					await client`select status from platform.conversation_executions
					where execution_id=${work.executionId}`;
				expect(pending?.status).toBe(timedOut ? "unknown" : "processing");
				const [pendingConversation] =
					await client`select status from platform.conversations where id=${work.conversationId}`;
				expect(pendingConversation?.status).toBe("active");
				const [attempt] = await client`select payload->>'errorCode' as code
					from platform.persisted_events where stream_id=${`outbox:${command.itemId}`}
					order by sequence desc limit 1`;
				expect(attempt?.code).toBe("STOP_CONFIRMATION_PENDING");
				nativeStatus = "cancelled";
				await waitForAvailableItem(command.itemId);
				expect(await useCase.dispatch(command)).toMatchObject({
					outcome: "accepted",
				});
				expect(sent).toEqual(
					timedOut ? ["turn.stop"] : ["turn.stop", "turn.stop"],
				);
				const [final] =
					await client`select c.status as conversation, e.status as execution
					from platform.conversations c join platform.conversation_executions e on e.conversation_id=c.id
					where e.execution_id=${work.executionId}`;
				expect(final).toEqual({
					conversation: "ready",
					execution: "cancelled",
				});
			} finally {
				await store.close();
			}
		},
	);

	it("recovers a lost first-turn acceptance ACK using the original pins", async () => {
		const work = await acceptedKeyWork("web");
		const first = await claim(work.itemId);
		try {
			if (first.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			expect(
				await first.store.prepareRuntimeDispatch({
					claim: first.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const original = await savedPreparationPins(work.executionId);
			expect(
				await first.store.retry({
					claim: first.decision.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_ACCEPTANCE_UNKNOWN",
					transition: {
						executionStatus: "unknown",
						conversationStatus: "active",
					},
				}),
			).toBe(true);
			await first.store.close();
			const recovery = await claim(work.itemId, "replacement-worker");
			try {
				if (recovery.decision.outcome !== "claimed")
					throw new Error("Expected recovery claim");
				expect(recovery.decision.claim).not.toHaveProperty(
					"acceptedOriginalHostSessionRef",
				);
				expect(
					await recovery.store.prepareRuntimeDispatch({
						claim: recovery.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(
					await recovery.store.recordRuntimeResponse({
						claim: recovery.decision.claim,
						hostSessionRef: "original-accepted-host",
						originalOperationAccepted: true,
						transition: {
							executionStatus: "processing",
							conversationStatus: "active",
						},
					}),
				).toBe(true);
				expect(
					await recovery.store.retry({
						claim: recovery.decision.claim,
						retryDelayMs: 0,
						errorCode: "RUNTIME_STREAM_INCOMPLETE",
						transition: {
							executionStatus: "unknown",
							conversationStatus: "active",
						},
					}),
				).toBe(true);
				const next = await claim(work.itemId, "receipt-worker");
				try {
					expect(next.decision).toMatchObject({
						outcome: "claimed",
						claim: { acceptedOriginalHostSessionRef: "original-accepted-host" },
					});
				} finally {
					await next.store.close();
				}
				const [saved] =
					await client`select original_operation_digest, original_submit_host_session_ref, accepted_original_host_session_ref from platform.conversation_executions where execution_id=${work.executionId}`;
				expect(saved).toEqual({
					original_operation_digest: original?.original_operation_digest,
					original_submit_host_session_ref: null,
					accepted_original_host_session_ref: "original-accepted-host",
				});
			} finally {
				await recovery.store.close();
			}
		} finally {
			await first.store.close();
		}
	});

	it("does not infer acceptance from a binding-only/unknown response or current Conversation Host", async () => {
		const work = await acceptedKeyWork("web");
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await store.recordRuntimeResponse({
					claim: decision.claim,
					hostSessionRef: "known-session-only",
					transition: {},
				}),
			).toBe(true);
			const [saved] =
				await client`select original_submit_host_session_ref, accepted_original_host_session_ref from platform.conversation_executions where execution_id=${work.executionId}`;
			expect(saved).toEqual({
				original_submit_host_session_ref: null,
				accepted_original_host_session_ref: null,
			});
			const query = new PostgresConversationQueryV1({ databaseUrl });
			try {
				expect(
					await query.readNativeMetadataObjectScopeV1({
						scope: { actorId: "actor-dispatch", channelId: "web" },
						conversationId: work.conversationId,
						executionId: work.executionId,
					}),
				).toMatchObject({ originalHostScopeRef: null });
			} finally {
				await query.close();
			}
		} finally {
			await store.close();
		}
	});

	it("rejects foreign/stale acceptance and never rebinds an accepted Host", async () => {
		const work = await acceptedKeyWork("web");
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			for (const change of [
				{ sessionGeneration: 2 },
				{ conversationId: "foreign-conversation" },
				{
					actorId: "foreign-user",
					relayKeyBinding: {
						purpose: "personal" as const,
						subjectId: "foreign-user",
						keyId: "foreign-fixture-key",
						keyVersion: 1,
					},
				},
				{ authorizationRevision: "foreign-revision" },
			]) {
				expect(
					await store.recordRuntimeResponse({
						claim: { ...decision.claim, ...change },
						hostSessionRef: "wrong-host",
						originalOperationAccepted: true,
						transition: {},
					}),
				).toBe(false);
			}
			expect(
				await store.recordRuntimeResponse({
					claim: decision.claim,
					hostSessionRef: "accepted-host",
					originalOperationAccepted: true,
					transition: {},
				}),
			).toBe(true);
			// Even if mutable Conversation facts drift, the accepted original cannot move.
			await client`update platform.conversations set host_session_ref=null where id=${work.conversationId}`;
			expect(
				await store.recordRuntimeResponse({
					claim: decision.claim,
					hostSessionRef: "wrong-host",
					originalOperationAccepted: true,
					transition: {},
				}),
			).toBe(false);
			const [saved] =
				await client`select accepted_original_host_session_ref from platform.conversation_executions where execution_id=${work.executionId}`;
			expect(saved?.accepted_original_host_session_ref).toBe("accepted-host");
		} finally {
			await store.close();
		}
	});

	it("resolves an accepted first-turn Host after Store restart without rewriting original pins", async () => {
		const work = await acceptedKeyWork("web");
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed") throw new Error("Expected claim");
			expect(
				await store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			const original = await savedPreparationPins(work.executionId);
			expect(original?.original_submit_host_session_ref).toBeNull();
			const accepted = {
				claim: decision.claim,
				hostSessionRef: "accepted-first-host",
				originalOperationAccepted: true as const,
				transition: {
					executionStatus: "processing" as const,
					conversationStatus: "active" as const,
				},
			};
			expect(await store.recordRuntimeResponse(accepted)).toBe(true);
			expect(await store.recordRuntimeResponse(accepted)).toBe(true);
			const saved = await savedPreparationPins(work.executionId);
			expect(saved?.original_submit_host_session_ref).toBeNull();
			expect(saved?.original_operation_digest).toBe(
				original?.original_operation_digest,
			);
			await store.close();
			const query = new PostgresConversationQueryV1({ databaseUrl });
			try {
				expect(
					await query.readNativeMetadataObjectScopeV1({
						scope: { actorId: "actor-dispatch", channelId: "web" },
						conversationId: work.conversationId,
						executionId: work.executionId,
					}),
				).toMatchObject({
					originalHostScopeRef: "accepted-first-host",
					executionId: work.executionId,
				});
			} finally {
				await query.close();
			}
		} finally {
			await store.close();
		}
	});

	it.each(["web", "api:user", "api:application"] as const)(
		"persists the accepted %s binding before dispatch and keeps it on recovery",
		async (channel) => {
			const work = await acceptedKeyWork(channel);
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected original claim");
				expect(
					await store.prepareRuntimeDispatch({
						claim: decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				const saved = await savedPreparationPins(work.executionId);
				expect(saved?.status).toBe("unknown");
				expect(saved?.runtime_submit_protocol).toBe("v4");
				expect(saved?.original_operation_digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
				expect(saved?.original_submit_host_session_ref).toBeNull();
				const original = await store.readRuntimeState({
					claim: decision.claim,
				});
				expect(original?.runtimeSubmitProtocol).toBe("v4");
				expect(original?.originalOperationDigest).toBe(
					saved?.original_operation_digest,
				);
				expect(original?.originalSubmitHostSessionRef).toBeNull();
				await client`update platform.conversation_messages set text='later mutable text' where message_id=${work.messageId}`;
				await client`update platform.conversations set host_session_ref='current-session' where id=${work.conversationId}`;
				const recovered = await store.readRuntimeState({
					claim: decision.claim,
				});
				expect(recovered?.hostSessionRef).toBe("current-session");
				expect(recovered?.originalSubmitHostSessionRef).toBeNull();
				expect(recovered?.originalOperationDigest).toBe(
					original?.originalOperationDigest,
				);
				expect(
					await store.prepareRuntimeDispatch({
						claim: decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(await savedPreparationPins(work.executionId)).toEqual(saved);
			} finally {
				await store.close();
			}
		},
	);

	it.each([
		"principal-kind",
		"principal-id",
		"missing-key",
		"expired-lease",
		"stale-fence",
		"pending-stop",
		"duplicate-origin",
		"partial-pin",
	] as const)(
		"does not write pins or occupy new work for %s",
		async (fault) => {
			const work = await acceptedKeyWork("api:application");
			if (fault === "missing-key")
				await client`update platform.conversation_executions set execution_source=null, relay_key_purpose=null,
     relay_key_subject_id=null, relay_key_id=null, relay_key_version=null where execution_id=${work.executionId}`;
			const { store, decision } = await claim(work.itemId);
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected original claim");
				if (fault === "principal-kind" || fault === "principal-id")
					await client`update platform.task_authorization_records set boundary=jsonb_set(boundary,
      ${fault === "principal-kind" ? "{principal,kind}" : "{principal,id}"}::text[],
      ${JSON.stringify(fault === "principal-kind" ? "user" : "other-actor")}::jsonb)
      where execution_id=${work.executionId}`;
				if (fault === "expired-lease")
					await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id=${work.itemId}`;
				if (fault === "stale-fence")
					await client`update platform.conversation_executions set delivery_fence=delivery_fence+1 where execution_id=${work.executionId}`;
				if (fault === "pending-stop") await seedStop(work);
				if (fault === "duplicate-origin")
					await client`insert into platform.outbox_items(id,scope_type,scope_id,operation,payload,trace_id,request_id)
      select ${`conversation:regenerate:${work.executionId}`},scope_type,scope_id,'conversation.turn.regenerate.v1',payload,trace_id,request_id
      from platform.outbox_items where id=${work.itemId}`;
				if (fault === "partial-pin") {
					const before = await savedPreparationPins(work.executionId);
					await expect(
						client`update platform.conversation_executions set original_operation_digest=${"a".repeat(43)} where execution_id=${work.executionId}`,
					).rejects.toThrow();
					expect(await savedPreparationPins(work.executionId)).toEqual(before);
					return;
				}
				const before = await savedPreparationPins(work.executionId);
				const preparing = store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				});
				if (fault === "principal-kind")
					await expect(preparing).rejects.toThrow();
				else expect(await preparing).not.toBe(true);
				const after = await savedPreparationPins(work.executionId);
				expect(after).toEqual(before);
				expect(after?.status).toBe("submitted");
				await client.begin(async (sql) => {
					await sql`select execution_id from platform.conversation_executions where execution_id=${work.executionId} for update nowait`;
					await sql`select id from platform.outbox_items where id=${work.itemId} for update nowait`;
				});
			} finally {
				await store.close();
			}
		},
	);

	it("rolls back occupied status and all pins when the original prepare CAS fails", async () => {
		const work = await acceptedKeyWork("api:user");
		const { store, decision } = await claim(work.itemId);
		try {
			if (decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			await client.unsafe(`create function platform.accepted_key_pin_failure() returns trigger language plpgsql as $$
    begin if new.runtime_submit_protocol is distinct from old.runtime_submit_protocol then raise exception 'PIN_WRITE_FAULT'; end if; return new; end $$`);
			await client.unsafe(`create trigger accepted_key_pin_failure before update on platform.conversation_executions
    for each row execute function platform.accepted_key_pin_failure()`);
			const before = await savedPreparationPins(work.executionId);
			await expect(
				store.prepareRuntimeDispatch({
					claim: decision.claim,
					leaseDurationMs: 30_000,
				}),
			).rejects.toThrow();
			expect(await savedPreparationPins(work.executionId)).toEqual(before);
			await client.begin(async (sql) => {
				await sql`select execution_id from platform.conversation_executions where execution_id=${work.executionId} for update nowait`;
				await sql`select id from platform.outbox_items where id=${work.itemId} for update nowait`;
			});
		} finally {
			await client.unsafe(
				"drop trigger if exists accepted_key_pin_failure on platform.conversation_executions",
			);
			await client.unsafe(
				"drop function if exists platform.accepted_key_pin_failure()",
			);
			await store.close();
		}
	});
});

describe("waiting Task original Store promotion", () => {
	it("keeps blocked work discoverable across restart and settles its expired deadline", async () => {
		const blocked = await acceptedKeyWork("api:user");
		const runnable = await seed("conversation.turn.submit.v1", {
			agentId: "other-agent",
		});
		await client`insert into platform.agent_principal_grants (agent_id, principal_type, principal_id, grant_type, authorization_revision) values ('agent-dispatch', 'user', 'actor-dispatch', 'use', 'use-dispatch')`;
		await client`insert into platform.agent_availability(agent_id,target_type,target_id) values('agent-dispatch','user','actor-dispatch') on conflict do nothing`;
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-dispatch', 'owner-a', now()) on conflict do nothing`;
		await client`update platform.agent_applications set service_availability='starting' where agent_id='agent-dispatch'`;
		await client`update platform.conversation_executions set status='waiting', task_wait_order=1, task_wait_deadline=clock_timestamp()+interval '60 seconds' where execution_id=${blocked.executionId}`;
		await client`update platform.outbox_items set available_at='infinity' where id=${blocked.itemId}`;
		const options = {
			databaseUrl,
			userDirectory: {
				resolveUser: async (userId: string) => ({
					schemaVersion: 1 as const,
					userId,
					accountStatus: "active" as const,
					organizationIds: [],
					authorizationRevision: "identity-dispatch",
				}),
			},
		};
		const claim = (itemId: string) => ({
			schemaVersion: 1 as const,
			itemId,
			workerId: "fairness-worker",
			leaseDurationMs: 30_000,
		});
		let store = new PostgresConversationDispatchStoreV1(options);
		try {
			expect(await store.claim(claim(blocked.itemId))).toMatchObject({
				outcome: "busy",
			});
			const page = await store.findDispatchable({
				limit: 256,
				afterItemId: blocked.itemId,
			});
			expect(page[0]?.itemId).toBe(runnable.itemId);
			expect(await store.claim(claim(runnable.itemId))).toMatchObject({
				outcome: "claimed",
			});
			await store.close();
			store = new PostgresConversationDispatchStoreV1(options);
			expect(await store.findDispatchable({ limit: 256 })).toContainEqual({
				itemId: blocked.itemId,
				operation: "conversation.turn.submit.v1",
			});
			expect(await store.claim(claim(blocked.itemId))).toMatchObject({
				outcome: "busy",
			});
			await client`update platform.conversation_executions set created_at=clock_timestamp()-interval '2 minutes', task_wait_deadline=clock_timestamp()-interval '1 minute' where execution_id=${blocked.executionId}`;
			await store.close();
			store = new PostgresConversationDispatchStoreV1(options);
			expect(await store.claim(claim(blocked.itemId))).toMatchObject({
				outcome: "failed",
			});
			const [execution] =
				await client`select status from platform.conversation_executions where execution_id=${blocked.executionId}`;
			expect(execution?.status).toBe("failed");
			const [outbox] =
				await client`select status from platform.outbox_items where id=${blocked.itemId}`;
			expect(outbox?.status).toBe("failed");
		} finally {
			await store.close();
		}
	});

	for (const channel of ["api:user", "api:application"] as const) {
		it.each(["standard", "custom"] as const)(
			`${channel} rechecks capacity and pins %s work before first dispatch`,
			async (sourceKind) => {
				await seedCapacityAgent("agent-dispatch", 8, sourceKind);
				const work = await acceptedKeyWork(channel);
				if (channel === "api:user") {
					await client`insert into platform.agent_principal_grants (agent_id, principal_type, principal_id, grant_type, authorization_revision) values ('agent-dispatch', 'user', 'actor-dispatch', 'use', 'use-dispatch')`;
					await client`insert into platform.agent_availability(agent_id,target_type,target_id) values('agent-dispatch','user','actor-dispatch') on conflict do nothing`;
				}
				if (channel === "api:application") {
					await client`insert into platform.platform_applications (id, name, responsible_user_id, authorization_revision) values ('actor-dispatch', 'Fixture', 'owner-a', 'identity-dispatch')`;
					await client`insert into platform.agent_principal_grants (agent_id, principal_type, principal_id, grant_type, authorization_revision) values ('agent-dispatch', 'application', 'actor-dispatch', 'use', 'use-dispatch')`;
					await client`insert into platform.agent_availability(agent_id,target_type,target_id) values('agent-dispatch','application','actor-dispatch') on conflict do nothing`;
				}
				await client`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-dispatch', 'owner-a', now()) on conflict do nothing`;
				if (sourceKind === "custom") {
					await client`update platform.conversation_executions set execution_source=null, relay_key_purpose=null, relay_key_subject_id=null, relay_key_id=null, relay_key_version=null,
					model_configuration_revision=null, model_option_id=null, reasoning_level=null where execution_id=${work.executionId}`;
					await client`update platform.outbox_items set payload=payload || '{"modelConfigurationRevision":null,"modelOptionId":null,"reasoningLevel":null}'::jsonb where id=${work.itemId}`;
				}
				await client`update platform.conversation_executions set status='waiting', task_wait_order=1, task_wait_deadline=clock_timestamp()+interval '60 seconds' where execution_id=${work.executionId}`;
				await client`update platform.outbox_items set available_at='infinity' where id=${work.itemId}`;
				const store = new PostgresConversationDispatchStoreV1({
					databaseUrl,
					userDirectory: {
						resolveUser: async (userId) => ({
							schemaVersion: 1,
							userId,
							accountStatus: "active",
							organizationIds: [],
							authorizationRevision: "identity-dispatch",
						}),
					},
				});
				try {
					expect(await store.findDispatchable({ limit: 8 })).toContainEqual({
						itemId: work.itemId,
						operation: "conversation.turn.submit.v1",
					});
					const decision = await store.claim({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "waiting-worker",
						leaseDurationMs: 30_000,
					});
					if (decision.outcome !== "claimed")
						throw new Error("Expected waiting claim");
					expect(decision.claim.executionStatus).toBe("waiting");
					expect(
						await store.readRuntimeState({ claim: decision.claim }),
					).not.toBeNull();
					expect(
						await store.prepareRuntimeDispatch({
							claim: decision.claim,
							leaseDurationMs: 30_000,
						}),
					).toBe(true);
					expect(await savedPreparationPins(work.executionId)).toMatchObject({
						status: "unknown",
						runtime_submit_protocol: sourceKind === "standard" ? "v4" : "v2",
						original_operation_digest:
							expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
					});
				} finally {
					await store.close();
				}
			},
		);
	}
});

// API 等待任务首次投递前写入原操作 pin，Worker 证明请求没有发出后退回原等待位置。
// 退回后的任务必须仍能再次投递、到期失败或被撤权取消，不能被认领永久判为 stale（#3173）。
describe("unsent first dispatch returned to waiting (#3173)", () => {
	const openTaskStore = () =>
		new PostgresConversationDispatchStoreV1({
			databaseUrl,
			userDirectory: {
				resolveUser: async (userId) => ({
					schemaVersion: 1,
					userId,
					accountStatus: "active",
					organizationIds: [],
					authorizationRevision: "identity-dispatch",
				}),
			},
		});
	const controlAuthorization: ConversationDispatchAuthorizationPortV1 = {
		async authorize({ claim }) {
			// 撤权后真实授权只给出控制用途（record.revokedAt -> authorization_revoked）。
			return {
				outcome: "allowed",
				authority: {
					schemaVersion: 1,
					agentId: claim.agentId,
					actorId: claim.actorId,
					channelId: claim.channelId,
					conversationId: claim.conversationId,
					executionId: claim.executionId,
					turnId: claim.turnId,
					sessionGeneration: claim.sessionGeneration,
					authorizationRevision: claim.authorizationRevision,
					runtimeGrant: "control",
					controlOnly: true,
				},
			};
		},
	};

	function claimTask(
		store: PostgresConversationDispatchStoreV1,
		itemId: string,
		workerId: string,
	) {
		return store.claim({
			schemaVersion: 1,
			itemId,
			workerId,
			leaseDurationMs: 30_000,
		});
	}

	async function waitingTask() {
		const work = await acceptedKeyWork("api:user");
		await client`insert into platform.agent_principal_grants (agent_id, principal_type, principal_id, grant_type, authorization_revision) values ('agent-dispatch', 'user', 'actor-dispatch', 'use', 'use-dispatch')`;
		await client`insert into platform.agent_availability(agent_id,target_type,target_id) values('agent-dispatch','user','actor-dispatch') on conflict do nothing`;
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at) values ('agent-dispatch', 'owner-a', now()) on conflict do nothing`;
		await client`update platform.conversation_executions set status='waiting', task_wait_order=1, task_wait_deadline=clock_timestamp()+interval '60 seconds' where execution_id=${work.executionId}`;
		await client`update platform.outbox_items set available_at='infinity' where id=${work.itemId}`;
		return work;
	}

	/** 首次认领并写入 unknown 与原操作 pin，相当于 Runtime 请求发出前的 write-ahead。 */
	async function prepareFirstDispatch(
		store: PostgresConversationDispatchStoreV1,
		work: Awaited<ReturnType<typeof seed>>,
	) {
		const decision = await claimTask(store, work.itemId, "first-worker");
		if (decision.outcome !== "claimed")
			throw new Error("Expected waiting claim");
		expect(decision.claim).toMatchObject({
			executionStatus: "waiting",
			taskWaitOrder: 1,
			hostSessionRef: null,
		});
		expect(
			await store.prepareRuntimeDispatch({
				claim: decision.claim,
				leaseDurationMs: 30_000,
			}),
		).toBe(true);
		return decision.claim;
	}

	/** Worker 证明请求没有发出（如 RUNTIME_ROUTE_STALE），任务退回原等待位置。 */
	async function releaseUnsent(
		store: PostgresConversationDispatchStoreV1,
		claim: ConversationDispatchClaimV1,
	) {
		expect(
			await store.releaseUnsentDispatch({
				claim,
				retryDelayMs: 0,
				errorCode: "RUNTIME_ROUTE_STALE",
			}),
		).toBe(true);
		await waitForAvailableItem(claim.itemId);
	}

	async function taskState(work: Awaited<ReturnType<typeof seed>>) {
		const [row] = await client`
			select e.status, e.task_wait_order::int as wait_order,
				e.task_wait_deadline as wait_deadline,
				e.delivery_fence::int as execution_fence,
				e.runtime_submit_protocol, e.original_operation_digest,
				e.original_submit_host_session_ref, e.last_runtime_cursor,
				o.status as outbox_status, o.delivery_fence::int as outbox_fence,
				m.status as message_status, m.failure_code
			from platform.conversation_executions e
			join platform.outbox_items o on o.id = ${work.itemId}
			join platform.conversation_messages m on m.message_id = ${work.messageId}
			where e.execution_id = ${work.executionId}
		`;
		return row;
	}

	async function lastTaskStatus(executionId: string) {
		const [row] = await client<{ event_payload: { status: string } }[]>`
			select event_payload from platform.conversation_events
			where execution_id = ${executionId} and event_type = 'task.status'
			order by sequence desc limit 1
		`;
		return row?.event_payload.status;
	}

	/** 会话占用：非终态执行或未完成 stop（与 waitingDecision 的 occupied 口径一致）。 */
	async function occupyingWork(conversationId: string) {
		const [row] = await client<{ count: number }[]>`
			select count(*)::int as count from platform.conversation_executions e
			where e.conversation_id = ${conversationId}
				and (e.status in ('waiting', 'submitted', 'processing', 'unknown')
					or exists (select 1 from platform.conversation_stops s
						where s.execution_id = e.execution_id and s.status = 'submitted'))
		`;
		return row?.count;
	}

	async function dispatchableItems(store: PostgresConversationDispatchStoreV1) {
		return (await store.findDispatchable({ limit: 256 })).map(
			(item) => item.itemId,
		);
	}

	function recordControl(
		authorization: PostgresTaskAuthorizationStoreV1,
		work: Awaited<ReturnType<typeof seed>>,
		reason: "authorization_revoked" | "stop",
	) {
		return authorization.recordControl({
			executionId: work.executionId,
			authorizationRecordId: `authorization-${work.executionId}`,
			reason,
			workerId: "api-owner-revoke:owner-a",
			traceId: "trace-3173-control",
			requestId: "request-3173-control",
		});
	}

	/** Owner 撤销 API 使用授权：与 agent-management 的撤销事务写入相同事实。 */
	async function revokeApiUse(
		authorization: PostgresTaskAuthorizationStoreV1,
		work: Awaited<ReturnType<typeof seed>>,
	) {
		await client`update platform.agent_principal_grants set revoked_at = now(), authorization_revision = 'use-revoked'
			where agent_id = 'agent-dispatch' and principal_type = 'user' and principal_id = 'actor-dispatch' and grant_type = 'use'`;
		return recordControl(authorization, work, "authorization_revoked");
	}

	it("dispatches the returned waiting Task again with its original pin, order and deadline (AC-1)", async () => {
		const work = await waitingTask();
		const store = openTaskStore();
		try {
			const first = await prepareFirstDispatch(store, work);
			const prepared = await taskState(work);
			expect(prepared).toMatchObject({
				status: "unknown",
				runtime_submit_protocol: "v4",
				original_operation_digest: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
				original_submit_host_session_ref: null,
				last_runtime_cursor: null,
				outbox_status: "processing",
			});
			await releaseUnsent(store, first);
			// 退回原等待位置：顺序、期限、fence 与原操作 pin 都不变。
			expect(await taskState(work)).toEqual({
				...prepared,
				status: "waiting",
				outbox_status: "retry_scheduled",
			});
			expect(await dispatchableItems(store)).toContain(work.itemId);
			const next = await claimTask(store, work.itemId, "second-worker");
			expect(next.outcome).toBe("claimed");
			if (next.outcome !== "claimed")
				throw new Error("Expected the returned Task to be claimable");
			expect(next.claim).toMatchObject({
				executionStatus: "waiting",
				taskWaitOrder: 1,
				hostSessionRef: null,
				runtimeCursor: null,
				stopPending: false,
			});
			expect(
				await store.prepareRuntimeDispatch({
					claim: next.claim,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			// 再次投递沿用原 pin，不从可变的消息/附件重建。
			expect(await taskState(work)).toMatchObject({
				status: "unknown",
				wait_order: 1,
				wait_deadline: prepared?.wait_deadline,
				runtime_submit_protocol: prepared?.runtime_submit_protocol,
				original_operation_digest: prepared?.original_operation_digest,
				original_submit_host_session_ref: null,
				outbox_status: "processing",
			});
			expect(
				await store.recordRuntimeResponse({
					claim: next.claim,
					hostSessionRef: "host-after-unsent-release",
					originalOperationAccepted: true,
					transition: {
						executionStatus: "processing",
						conversationStatus: "active",
					},
				}),
			).toBe(true);
			expect((await taskState(work))?.status).toBe("processing");
		} finally {
			await store.close();
		}
	});

	it("fails the returned waiting Task at its original deadline and frees the Conversation (AC-2)", async () => {
		const work = await waitingTask();
		const store = openTaskStore();
		try {
			await releaseUnsent(store, await prepareFirstDispatch(store, work));
			await client`update platform.conversation_executions set created_at=clock_timestamp()-interval '2 minutes', task_wait_deadline=clock_timestamp()-interval '1 minute' where execution_id=${work.executionId}`;
			expect(await claimTask(store, work.itemId, "deadline-worker")).toEqual({
				outcome: "failed",
			});
			expect(await taskState(work)).toMatchObject({
				status: "failed",
				outbox_status: "failed",
				message_status: "failed",
				failure_code: "TASK_WAIT_TIMEOUT",
			});
			expect(await lastTaskStatus(work.executionId)).toBe("failed");
			expect(await occupyingWork(work.conversationId)).toBe(0);
			// 终结后不再被反复认领。
			expect(await claimTask(store, work.itemId, "deadline-worker")).toEqual({
				outcome: "failed",
			});
			expect(await dispatchableItems(store)).not.toContain(work.itemId);
		} finally {
			await store.close();
		}
	});

	it("cancels the returned waiting Task revoked before release and settles its stop (AC-3)", async () => {
		const work = await waitingTask();
		const store = openTaskStore();
		const authorization = new PostgresTaskAuthorizationStoreV1({
			databaseUrl,
		});
		const runtimeHost = new FakeConversationRuntimeHostV1();
		try {
			const first = await prepareFirstDispatch(store, work);
			// 投递前占位（unknown）期间 Owner 撤销 API 使用授权：执行可能在途，按原规则创建 stop。
			await revokeApiUse(authorization, work);
			const [stop] = await client<
				{ stop_request_id: string; status: string }[]
			>`select stop_request_id, status from platform.conversation_stops where execution_id = ${work.executionId}`;
			expect(stop?.status).toBe("submitted");
			if (!stop) throw new Error("Expected revocation stop");
			const stopItem = `conversation:stop:${stop.stop_request_id}`;
			// Runtime 随后证明请求没有发出，任务退回原等待位置。
			await releaseUnsent(store, first);
			expect((await taskState(work))?.status).toBe("waiting");
			await waitForAvailableItem(stopItem);
			// stop 不推进等待中的执行，只能等提交条目先收敛。
			expect(await claimTask(store, stopItem, "stop-worker")).toEqual({
				outcome: "stale",
			});
			expect(await claimTask(store, work.itemId, "second-worker")).toEqual({
				outcome: "failed",
			});
			expect(await taskState(work)).toMatchObject({
				status: "cancelled",
				outbox_status: "failed",
				message_status: "failed",
				failure_code: "AUTHORIZATION_REVOKED",
			});
			expect(await lastTaskStatus(work.executionId)).toBe("cancelled");
			// 原 stop 按既有终态路径在本地完成，不调用 Runtime。
			const stopOutcome = await createConversationDispatchUseCaseV1(
				{
					store,
					runtimeHost,
					authorization: controlAuthorization,
					events: {
						async persist() {
							throw new Error("The unsent Task has no Runtime events");
						},
					},
				},
				{ retryDelayMs: 0 },
			).dispatch({
				schemaVersion: 1,
				itemId: stopItem,
				workerId: "stop-worker",
			});
			expect(stopOutcome).toMatchObject({ outcome: "already_completed" });
			expect(runtimeHost.sideEffectCount()).toBe(0);
			const [settled] = await client`
				select request.status, outbox.status as outbox_status
				from platform.conversation_stops request
				join platform.outbox_items outbox on outbox.id = ${stopItem}
				where request.execution_id = ${work.executionId}
			`;
			expect(settled).toEqual({
				status: "completed",
				outbox_status: "succeeded",
			});
			expect(await occupyingWork(work.conversationId)).toBe(0);
			expect(await claimTask(store, work.itemId, "later-worker")).toEqual({
				outcome: "failed",
			});
			expect(await claimTask(store, stopItem, "later-worker")).toEqual({
				outcome: "succeeded",
			});
			const remaining = await dispatchableItems(store);
			expect(remaining).not.toContain(work.itemId);
			expect(remaining).not.toContain(stopItem);
		} finally {
			await authorization.close();
			await store.close();
		}
	});

	it.each([
		["authorization_revoked", "AUTHORIZATION_REVOKED"],
		["stop", "TASK_CANCELLED"],
	] as const)(
		"settles %s control on the returned waiting Task in the control transaction (AC-3)",
		async (reason, failureCode) => {
			const work = await waitingTask();
			const store = openTaskStore();
			const authorization = new PostgresTaskAuthorizationStoreV1({
				databaseUrl,
			});
			try {
				await releaseUnsent(store, await prepareFirstDispatch(store, work));
				await expect(
					reason === "authorization_revoked"
						? revokeApiUse(authorization, work)
						: recordControl(authorization, work, reason),
				).resolves.toMatchObject({ controlRecordId: expect.any(String) });
				expect(await taskState(work)).toMatchObject({
					status: "cancelled",
					outbox_status: "failed",
					message_status: "failed",
					failure_code: failureCode,
				});
				// 已退回等待的任务没有在途投递，不需要 stop。
				expect(
					await client`select status from platform.conversation_stops where execution_id = ${work.executionId}`,
				).toEqual([]);
				expect(await occupyingWork(work.conversationId)).toBe(0);
				expect(await claimTask(store, work.itemId, "later-worker")).toEqual({
					outcome: "failed",
				});
			} finally {
				await authorization.close();
				await store.close();
			}
		},
	);

	it.each(["dispatch", "deadline"] as const)(
		"settles a returned waiting Task that continues an existing Host Session (%s)",
		async (mode) => {
			const work = await waitingTask();
			// 续接已有会话：pin 在发送前就记录了会话当前的 Host 会话。
			await client`update platform.conversations set host_session_ref = 'host-existing' where id = ${work.conversationId}`;
			const store = openTaskStore();
			try {
				const first = await claimTask(store, work.itemId, "first-worker");
				if (first.outcome !== "claimed")
					throw new Error("Expected waiting claim");
				expect(first.claim.hostSessionRef).toBe("host-existing");
				expect(
					await store.prepareRuntimeDispatch({
						claim: first.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect((await taskState(work))?.original_submit_host_session_ref).toBe(
					"host-existing",
				);
				await releaseUnsent(store, first.claim);
				if (mode === "dispatch") {
					const next = await claimTask(store, work.itemId, "second-worker");
					expect(next.outcome).toBe("claimed");
				} else {
					await client`update platform.conversation_executions set created_at=clock_timestamp()-interval '2 minutes', task_wait_deadline=clock_timestamp()-interval '1 minute' where execution_id=${work.executionId}`;
					expect(
						await claimTask(store, work.itemId, "deadline-worker"),
					).toEqual({ outcome: "failed" });
					expect(await taskState(work)).toMatchObject({
						status: "failed",
						failure_code: "TASK_WAIT_TIMEOUT",
					});
				}
			} finally {
				await store.close();
			}
		},
	);

	it.each([
		"original_submit_host_session_ref",
		"last_runtime_cursor",
		"accepted_original_host_session_ref",
	] as const)(
		"keeps a waiting Task whose pin carries %s out of local waiting settlement (AC-4)",
		async (column) => {
			const work = await waitingTask();
			const store = openTaskStore();
			const authorization = new PostgresTaskAuthorizationStoreV1({
				databaseUrl,
			});
			try {
				await releaseUnsent(store, await prepareFirstDispatch(store, work));
				await client`update platform.conversation_executions
					set ${client(column)} = ${`${column}-evidence`}
					where execution_id = ${work.executionId}`;
				await client`update platform.conversation_executions set created_at=clock_timestamp()-interval '2 minutes', task_wait_deadline=clock_timestamp()-interval '1 minute' where execution_id=${work.executionId}`;
				const snapshot = async () => ({
					executions:
						await client`select * from platform.conversation_executions where execution_id = ${work.executionId}`,
					outboxes:
						await client`select * from platform.outbox_items where scope_id = ${work.conversationId} order by id`,
					messages:
						await client`select * from platform.conversation_messages where message_id = ${work.messageId}`,
					stops:
						await client`select * from platform.conversation_stops where execution_id = ${work.executionId}`,
					events:
						await client`select event_id from platform.conversation_events where execution_id = ${work.executionId} order by sequence`,
					controls:
						await client`select id from platform.task_control_records where execution_id = ${work.executionId}`,
					authorizations:
						await client`select revoked_at from platform.task_authorization_records where execution_id = ${work.executionId}`,
				});
				const before = await snapshot();
				// 可能已发送的执行不在本地按等待到期或撤权收敛，保持原有的 stale。
				expect(await claimTask(store, work.itemId, "negative-worker")).toEqual({
					outcome: "stale",
				});
				await expect(
					recordControl(authorization, work, "authorization_revoked"),
				).rejects.toBeInstanceOf(TaskAuthorizationStoreError);
				expect(await snapshot()).toEqual(before);
			} finally {
				await authorization.close();
				await store.close();
			}
		},
	);
});

describe("idle Session Sandbox upgrade (#1523)", () => {
	const sandboxPolicy = {
		namespace: workloadTestPolicy.namespace,
		resourceConfigurationHash:
			workloadResourceConfigurationHashV1(workloadTestPolicy),
	};
	const acsSandboxPolicy = {
		...sandboxPolicy,
		resourceConfigurationHash: workloadResourceConfigurationHashV1({
			...workloadTestPolicy,
			sessionRuntimePlacement: { compute: "acs", architecture: "amd64" },
		}),
	};
	const kinds = [
		"Pod",
		"Service",
		"ServiceAccount",
		"PersistentVolumeClaim",
		"NetworkPolicy",
		"Secret",
	] as const;
	function computeCompatible(retained: string, verified: string) {
		const compatible = [
			sandboxPolicy.resourceConfigurationHash,
			acsSandboxPolicy.resourceConfigurationHash,
		];
		return compatible.includes(retained) && compatible.includes(verified);
	}
	const sandboxUserDirectory = {
		async resolveUser(userId: string) {
			return {
				schemaVersion: 1 as const,
				userId,
				accountStatus: "active" as const,
				organizationIds: [],
				authorizationRevision: "directory-current",
			};
		},
	};
	const sandboxStore = (policy: SessionSandboxWorkerPolicyV1 = sandboxPolicy) =>
		new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: policy,
			userDirectory: sandboxUserDirectory,
		});

	/** The state a production prepare leaves: verified policy, six owned
	 * resources and the settled original intent carrying its deployment. */
	async function prepared(
		work: { conversationId: string },
		core = false,
		originalPolicy?: typeof sandboxPolicy,
	) {
		const [workload] =
			await client`select state from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		if (originalPolicy)
			await client`update platform.workload_reconciliations set state =
				jsonb_set(jsonb_set(state, '{verified,executionCapacity,resourceConfigurationHash}', to_jsonb(${originalPolicy.resourceConfigurationHash}::text)),
					'{candidate,executionCapacity,resourceConfigurationHash}', to_jsonb(${originalPolicy.resourceConfigurationHash}::text))
				where agent_id = 'agent-dispatch'`;
		const [allocation] = await client<
			{
				sandbox_id: string;
				resource_name: string;
				resource_policy: Record<string, unknown>;
			}[]
		>`select sandbox_id, resource_name, resource_policy from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`;
		if (!allocation) throw new Error("Expected allocation");
		const namespace = core
			? "ack-community-m1-4405"
			: (originalPolicy ?? sandboxPolicy).namespace;
		const resources = (core ? (["Sandbox", ...kinds] as const) : kinds).map(
			(kind) => ({
				kind,
				namespace,
				name: allocation.resource_name,
				uid: `${allocation.sandbox_id}-${kind}`,
				resourceVersion: "1",
				...(core && kind === "Pod"
					? { controllerUid: `${allocation.sandbox_id}-Sandbox` }
					: {}),
			}),
		);
		await client`update platform.session_sandbox_allocations set
			resource_policy = ${client.json({ ...allocation.resource_policy, namespace, ...(originalPolicy ? { resourceConfigurationHash: originalPolicy.resourceConfigurationHash } : {}), ...(core ? { podController: "sig-core-v1.0.12" } : {}) } as Parameters<typeof client.json>[0])},
			resource_observation = ${client.json({ status: "ready", resources })}
			where conversation_id = ${work.conversationId}`;
		const itemId = `conversation:sandbox:${work.conversationId}:1`;
		await client`insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id, status,
			 available_at, created_at, updated_at)
			values (${itemId}, 'conversation', ${work.conversationId}, 'conversation.sandbox.reconcile.v1',
				${client.json({
					schemaVersion: 1,
					conversationId: work.conversationId,
					sessionGeneration: 1,
					deployment: workload!.state.verified.deployment,
					modelProjection: null,
				})}, 'trace-prepared', 'request-prepared', 'succeeded', now(), now(), now())`;
		return { itemId, resources, sandboxId: allocation.sandbox_id };
	}

	it.each([
		"stdio",
		"ordinary",
		"idle before stdio",
		"idle after stdio",
	] as const)(
		"reconciles the ordinary Session across a %s Workload",
		async (mode) => {
			const idle = mode.startsWith("idle");
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: idle ? "completed" : "submitted",
			});
			const agentId = "agent-dispatch";
			const policy = { ...sandboxPolicy, namespace: "agent-infra-preview-p2" };
			const sandbox = await prepared(work, false, policy);
			const [allocation] = await client<{ image_digest: string }[]>`
			select resource_policy->>'imageDigest' as image_digest
			from platform.session_sandbox_allocations where sandbox_id = ${sandbox.sandboxId}`;
			if (!allocation) throw new Error("Expected original allocation");
			const base = {
				agentId,
				templateId: "codex",
				configurationRevision: 4,
				imageDigest: allocation.image_digest,
			};
			const ordinary = sessionSandboxModelProjectionFixture(base);
			const stdio = sessionSandboxModelProjectionFixture({
				...base,
				transport: "paseo-sdk-pod",
				paseoStdioCandidate: {
					sha256: "d".repeat(64),
					provider: "codex",
					validUntil: Date.now() + 60_000,
				},
			});
			await client`update platform.outbox_items
			set payload = jsonb_set(payload, '{modelProjection}', ${client.json(ordinary)}::jsonb)
			where id = ${sandbox.itemId}`;
			const model = {
				catalogRevision: stdio.catalogRevision,
				defaultOptionId: stdio.defaultOptionId,
				defaultReasoningLevel: stdio.defaultReasoningLevel,
				options: stdio.options.map(
					({ optionId, endpoint, modelId, reasoningLevels }) => ({
						optionId,
						endpointId: endpoint.endpointId,
						modelId,
						reasoningLevels,
						credential: {
							secretId: "model-secret-dispatch",
							version: 1,
							isSet: true,
						},
					}),
				),
			};
			const deploy = async () => {
				await reverify();
				for (const phase of ["candidate", "verified"]) {
					await client`update platform.workload_reconciliations set state = jsonb_set(
				jsonb_set(jsonb_set(state, array[${phase}, 'modelProjection'], ${client.json(mode === "ordinary" ? ordinary : stdio)}::jsonb),
					array[${phase}, 'configuration', 'source', 'templateId'], '"codex"'::jsonb),
				array[${phase}, 'configuration', 'modelConfiguration'], ${client.json(model)}::jsonb)
				where agent_id = ${agentId}`;
				}
			};
			if (mode !== "idle before stdio") await deploy();
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values (${agentId}, 'actor-dispatch', now())`;
			const store = sandboxStore(policy);
			try {
				if (idle) {
					await client`update platform.conversations set updated_at = clock_timestamp() - interval '31 minutes' where id = ${work.conversationId}`;
					expect(await upgrade(30 * 60 * 1000)).toBe(1);
					const request = {
						schemaVersion: 1 as const,
						itemId: sandbox.itemId,
						workerId: "ordinary-resume-worker",
						leaseDurationMs: 30_000,
					};
					const originalDrain = await store.claimSandboxReconciliation(request);
					if (!originalDrain?.lifecycle) throw new Error("Expected idle drain");
					const authority = originalDrain.lifecycle.authority;
					let drain: SessionSandboxReconciliationClaimV1 = originalDrain;
					const { sandbox: binding } = drain;
					const pvc = sandbox.resources.find(
						(resource) => resource.kind === "PersistentVolumeClaim",
					);
					if (!pvc) throw new Error("Expected original PVC");
					const removed = [];
					for (const resource of sandbox.resources.filter(
						(resource) => resource.kind !== "PersistentVolumeClaim",
					)) {
						const preconditions = {
							uid: resource.uid,
							resourceVersion: resource.resourceVersion,
						};
						const absence = {
							kind: resource.kind,
							namespace: resource.namespace,
							name: resource.name,
						};
						const deletion = {
							schemaVersion: 1 as const,
							state: "delete-requested" as const,
							deleteAttemptId: `idle-stdio-${resource.kind}`,
							deleteAttempted: false,
							deleteCallResult: "not-attempted" as const,
							sourceGeneration: 1,
							resourceFence: 1,
							managementFence: authority.managementFence,
							resource,
							preconditions,
						};
						for (const progress of [
							deletion,
							{ ...deletion, state: "absent" as const, absence },
						]) {
							const result = await store.recordSandboxDeletionProgress({
								claim: drain,
								progress,
								leaseDurationMs: request.leaseDurationMs,
							});
							if (result.status !== "committed")
								throw new Error("Expected deletion progress");
							drain = result.claim;
						}
						removed.push({ resource, preconditions, absence });
					}
					expect(
						await store.recordSandboxObservation({
							claim: drain,
							observation: {
								status: "stopped",
								resources: [pvc],
								sourceStop: {
									schemaVersion: 1,
									sandboxId: binding.sandboxId,
									sessionId: binding.sessionId,
									sourceGeneration: 1,
									sourceResourceFence: 1,
									targetGeneration: 1,
									targetResourceFence: drain.resourceFence,
									removed,
									retainedPVC: pvc,
								},
							},
						}),
					).toBe("committed");
					if (mode === "idle before stdio") await deploy();
					await client.begin((transaction) =>
						requestSessionSandboxResume(
							transaction,
							work.conversationId,
							new Date(),
						),
					);
					const waitReasons: string[] = [];
					const resume = await store.claimSandboxReconciliation(
						request,
						(reason) => {
							waitReasons.push(reason);
						},
					);
					expect(waitReasons).toEqual([]);
					expect(resume).toMatchObject({
						purpose: "prepare",
						sandbox: binding,
						previousObservation: { resources: [pvc] },
						modelProjection: ordinary,
						deployment: { workloadRevision: 4 },
					});
					if (!resume) throw new Error("Expected ordinary Session preparation");
					expect(
						await store.prepareSandboxReconciliation({
							claim: resume,
							leaseDurationMs: request.leaseDurationMs,
						}),
					).toBe(true);
					return;
				}
				if (mode === "stdio") expect(await upgrade()).toBe(0);
				const outcome = await store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "ordinary-session-worker",
					leaseDurationMs: 30_000,
				});
				if (outcome.outcome !== "claimed")
					throw new Error("Expected dispatch claim");
				const { claim } = outcome;
				if (mode === "ordinary") {
					await expect(
						store.prepareRuntimeDispatch({ claim, leaseDurationMs: 30_000 }),
					).resolves.toBe("sandbox_wait");
					return;
				}
				expect(
					(await store.readRuntimeState({ claim }))?.sandboxResource,
				).toMatchObject({
					retainedOrdinaryBusiness: true,
					retainedPaseoSource: { modelProjection: ordinary },
				});
				expect(
					await store.prepareRuntimeDispatch({
						claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				const [target] =
					await client`select managed_runtime_target from platform.conversation_executions
				where execution_id = ${work.executionId}`;
				expect(target?.managed_runtime_target?.sessionPodUid).toBe(
					sandbox.resources.find((resource) => resource.kind === "Pod")?.uid,
				);
			} finally {
				await store.close();
			}
		},
	);

	it("refuses an accepted managed stdio withdrawal Host whose original scope cannot be determined", async () => {
		const agentId = "agent-dispatch";
		const { verified } = await seedCapacityAgent(agentId);
		const { imageDigest } = verified.deployment;
		await reviseConfiguration(agentId);
		await client`update platform.agent_configuration_revisions set configuration =
			jsonb_set(configuration, '{source,templateId}', '"codex"'::jsonb)
			where agent_id = ${agentId} and revision = 4`;
		const namespace = "agent-infra-preview-p2";
		const uid = "12345678-abcd-1234-abcd-123456abcdef";
		const input = {
			databaseUrl,
			sourceCommit: "e".repeat(40),
			scope: { sha256: "d".repeat(64), validUntil: 2_000 },
			target: {
				slot: "p2",
				clusterUid: uid,
				namespaceUid: uid,
				installationId: uid,
				agentId,
				templateId: "codex",
				provider: "codex",
				configurationRevision: 4,
				runtimeRevision: 4,
				installedRun: 1,
				installedAttempt: 1,
				imageDigest,
				transport: "paseo-sdk-pod",
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
			} as const,
		};
		await expect(readPaseoStdioWithdrawalSessionsV1(input)).resolves.toEqual(
			[],
		);

		const work = await seed("conversation.turn.submit.v1", { agentId });
		const { itemId, sandboxId } = await prepared(work, false, {
			...sandboxPolicy,
			namespace,
		});
		const hostSessionRef = "accepted-original-host";
		await client`update platform.conversations set host_session_ref = ${hostSessionRef}
			where id = ${work.conversationId}`;
		await client`update platform.conversation_executions set status = 'unknown',
			runtime_submit_protocol = 'v4', original_operation_digest = ${"a".repeat(43)},
			accepted_original_host_session_ref = ${hostSessionRef}
			where execution_id = ${work.executionId}`;

		const ordinary = sessionSandboxModelProjectionFixture({
			agentId,
			templateId: "codex",
			configurationRevision: 4,
			imageDigest,
		});
		await client`update platform.outbox_items set payload =
			jsonb_set(payload, '{modelProjection}', ${client.json(ordinary)}::jsonb)
			where id = ${itemId}`;
		await expect(readPaseoStdioWithdrawalSessionsV1(input)).resolves.toEqual(
			[],
		);

		await client`delete from platform.outbox_items where id = ${itemId}`;
		await client`update platform.session_sandbox_allocations set resource_policy = null
			where sandbox_id = ${sandboxId}`;
		for (let read = 0; read < 2; read++)
			await expect(readPaseoStdioWithdrawalSessionsV1(input)).rejects.toThrow(
				"PASEO_STDIO_WITHDRAWAL_UNAVAILABLE",
			);
		expect(await dispatchState(work)).toMatchObject({
			execution_status: "unknown",
		});

		const personal = client.json({
			ownerId: "actor-dispatch",
			serviceId: "personal-runtime",
			serviceRevision: 1,
			bindingRevision: 1,
			deviceRef: "personal-device",
			runtimeRef: "personal-host",
		});
		await client`update platform.conversations set personal_runtime_target = ${personal}
			where id = ${work.conversationId}`;
		await client`update platform.conversation_executions set personal_runtime_target = ${personal}
			where execution_id = ${work.executionId}`;
		await expect(readPaseoStdioWithdrawalSessionsV1(input)).resolves.toEqual(
			[],
		);
	});

	it.each(["codex", "claude", "pi", "opencode"] as const)(
		"finds the original %s stdio Host after rollback",
		async (provider) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "unknown",
				hostSessionRef: "original-stdio-host",
			});
			const policy = { ...sandboxPolicy, namespace: "agent-infra-preview-p2" };
			const preparedSession = await prepared(work, false, policy);
			const pod = preparedSession.resources.find(
				(resource) => resource.kind === "Pod",
			);
			const [allocation] =
				await client`select resource_policy from platform.session_sandbox_allocations
				where sandbox_id = ${preparedSession.sandboxId}`;
			if (!pod || !allocation) throw new Error("Expected original allocation");
			const { imageDigest, configurationRevision: runtimeRevision } =
				allocation.resource_policy;
			const { sandboxId, itemId } = preparedSession;
			const candidate = {
				sha256: "d".repeat(64),
				validUntil: 2_000,
				provider,
				sourceCommit: "e".repeat(40),
			};
			const browserScopeSha256 = "a".repeat(64);
			const projection = sessionSandboxModelProjectionFixture({
				agentId: "agent-dispatch",
				configurationRevision: runtimeRevision,
				imageDigest,
				templateId: provider,
				driver: provider === "opencode" ? "acp" : provider,
				transport: "paseo-sdk-pod",
				paseoStdioCandidate: candidate,
				...(provider === "claude" && {
					claudePaseoScope: {
						sha256: browserScopeSha256,
						validUntil: candidate.validUntil,
					},
				}),
			});
			await client`update platform.outbox_items
				set payload = jsonb_set(payload, '{modelProjection}', ${client.json(projection)}::jsonb)
				where id = ${itemId}`;
			await client`insert into platform.conversation_audit_events
				(id, conversation_id, agent_id, actor_id, action, trace_id, request_id, occurred_at, details)
				values (${`withdrawal:${sandboxId}`}, ${work.conversationId}, 'agent-dispatch', 'actor-dispatch',
					'conversation.sandbox.allocated', 'stdio', 'stdio', now(),
					${client.json({ sandboxId, sessionGeneration: 1, paseoStdioCandidate: candidate })})`;
			const [registered] =
				await client`select registration from platform.runtime_target_registrations
				where agent_id = 'agent-dispatch' and source = 'managed'`;
			if (!registered) throw new Error("Expected original registration");
			const registration = registered.registration;
			await client`update platform.conversation_executions set managed_runtime_target =
				${client.json({ registration, sessionPodUid: pod.uid })}
				where execution_id = ${work.executionId}`;
			await reviseConfiguration();
			await client`update platform.agent_configuration_revisions set configuration =
				jsonb_set(configuration, '{source,templateId}', to_jsonb(${provider}::text))
				where agent_id = 'agent-dispatch' and revision = 4`;
			await reverify();
			const target = {
				slot: "p2",
				clusterUid: "12345678-abcd-1234-abcd-123456abcdef",
				namespaceUid: "12345678-abcd-1234-abcd-123456abcdef",
				installationId: "12345678-abcd-1234-abcd-123456abcdef",
				agentId: "agent-dispatch",
				templateId: provider,
				provider,
				configurationRevision: 4,
				runtimeRevision,
				installedRun: 1,
				installedAttempt: 1,
				imageDigest,
				transport: "paseo-sdk-pod",
				paseoVersion: "0.17.4",
				sessionLayout: "session-sandbox",
				...(provider === "claude" && { browserScopeSha256 }),
			} as const;
			const { sha256, validUntil } = candidate;
			const input = {
				databaseUrl,
				target,
				scope: { sha256, validUntil },
				sourceCommit: candidate.sourceCommit,
			};
			expect(await readPaseoStdioWithdrawalSessionsV1(input)).toMatchObject([
				{
					state: {
						sandbox: { sandboxId, generation: 1 },
						retainedPaseoSource: { modelProjection: projection },
					},
					registeredRuntime: {
						hostPodUid: registration.podUid,
						sessionPodUid: pod.uid,
					},
				},
			]);
			const unavailable = "PASEO_STDIO_WITHDRAWAL_UNAVAILABLE";
			await expect(
				readPaseoStdioWithdrawalSessionsV1({
					...input,
					scope: { sha256, validUntil: validUntil + 1 },
				}),
			).rejects.toThrow(unavailable);
			await expect(
				readPaseoStdioWithdrawalSessionsV1({
					...input,
					sourceCommit: "f".repeat(40),
				}),
			).rejects.toThrow(unavailable);
			if (provider === "claude")
				await expect(
					readPaseoStdioWithdrawalSessionsV1({
						...input,
						target: { ...target, browserScopeSha256: "b".repeat(64) },
					}),
				).rejects.toThrow(unavailable);
			for (const originalRegistration of [
				null,
				{ registration, sessionPodUid: "replacement-pod" },
				{
					registration: { ...registration, fence: registration.fence + 1 },
					sessionPodUid: pod.uid,
				},
			]) {
				await client`update platform.conversation_executions set managed_runtime_target =
					${originalRegistration ? client.json(originalRegistration) : null}
					where execution_id = ${work.executionId}`;
				await expect(readPaseoStdioWithdrawalSessionsV1(input)).rejects.toThrow(
					unavailable,
				);
			}
			await client`update platform.conversation_executions set managed_runtime_target =
				${client.json({ registration, sessionPodUid: pod.uid })}
				where execution_id = ${work.executionId}`;

			const historicalExecution = `historical-${work.executionId}`;
			await client`insert into platform.conversation_executions
				(execution_id, conversation_id, sandbox_id, agent_id, actor_id, channel_id, turn_id, status,
					session_generation, delivery_fence, authorization_revision, created_at, updated_at, managed_runtime_target)
				select ${historicalExecution}, conversation_id, sandbox_id, agent_id, actor_id, channel_id, 'historical-turn', 'completed',
					session_generation, delivery_fence, authorization_revision, now(), now(), managed_runtime_target
				from platform.conversation_executions where execution_id = ${work.executionId}`;
			for (const protocol of [null, "v2"] as const) {
				await client`update platform.conversation_executions set managed_runtime_target = null,
					status = ${protocol ? "processing" : "unknown"}, runtime_submit_protocol = ${protocol},
					original_operation_digest = ${protocol ? "a".repeat(43) : null}
					where execution_id = ${work.executionId}`;
				await expect(readPaseoStdioWithdrawalSessionsV1(input)).rejects.toThrow(
					unavailable,
				);
			}
			await client`delete from platform.conversation_executions where execution_id = ${historicalExecution}`;
			await client`update platform.conversation_executions set managed_runtime_target =
				${client.json({ registration, sessionPodUid: pod.uid })},
				status = 'unknown', runtime_submit_protocol = null, original_operation_digest = null
				where execution_id = ${work.executionId}`;

			const noStdio = sessionSandboxModelProjectionFixture({
				agentId: target.agentId,
				configurationRevision: runtimeRevision,
				imageDigest,
				templateId: provider,
				driver: provider === "opencode" ? "acp" : provider,
				transport: "paseo-sdk-pod",
				...(provider === "claude" && {
					claudePaseoScope: { sha256: browserScopeSha256, validUntil },
				}),
			});
			const setProjection = (
				model: typeof projection,
			) => client`update platform.outbox_items
				set payload = jsonb_set(payload, '{modelProjection}', ${client.json(model)}::jsonb)
				where id = ${itemId}`;
			await setProjection(noStdio);
			await expect(readPaseoStdioWithdrawalSessionsV1(input)).rejects.toThrow(
				unavailable,
			);
			await client`update platform.conversation_audit_events set details = details - 'paseoStdioCandidate'
				where conversation_id = ${work.conversationId} and action = 'conversation.sandbox.allocated'`;
			expect(await readPaseoStdioWithdrawalSessionsV1(input)).toEqual([]);
			await setProjection(projection);
			await expect(readPaseoStdioWithdrawalSessionsV1(input)).rejects.toThrow(
				unavailable,
			);
			await client`update platform.conversation_audit_events set details =
				jsonb_set(details, '{paseoStdioCandidate}', ${client.json(candidate)}::jsonb)
				where conversation_id = ${work.conversationId} and action = 'conversation.sandbox.allocated'`;

			const [original] = await readPaseoStdioWithdrawalSessionsV1(input);
			if (!original?.state.retainedPaseoSource)
				throw new Error("Expected the persisted original preparation");
			const source = original.state.retainedPaseoSource;
			const [application] = await client`update platform.agent_applications set
				status = 'stopped', desired_state = 'stopped', service_availability = null,
				fence = fence + 1, workload_revision = workload_revision + 1
				where agent_id = ${target.agentId}
				returning id, management_revision, fence, workload_revision`;
			if (!application) throw new Error("Expected the management application");
			const lifecycle = {
				schemaVersion: 1,
				source,
				authority: {
					kind: "management",
					applicationId: application.id,
					managementRevision: Number(application.management_revision),
					managementFence: Number(application.fence),
					workloadRevision: Number(application.workload_revision),
					targetDesiredState: "stopped",
				},
			};
			await client`update platform.outbox_items set payload =
				jsonb_set(payload, '{lifecycle}', ${client.json(lifecycle as unknown as Parameters<typeof client.json>[0])}::jsonb)
				where id = ${itemId}`;
			await client`update platform.session_sandbox_allocations set desired_state = 'stopped',
				status = 'unknown', resource_fence = resource_fence + 1 where sandbox_id = ${sandboxId}`;
			const [before] =
				await client`select * from platform.session_sandbox_allocations where sandbox_id = ${sandboxId}`;
			expect(await readPaseoStdioWithdrawalSessionsV1(input)).toMatchObject([
				{
					state: { status: "unknown", controlSource: source },
				},
			]);
			expect(
				await client`select * from platform.session_sandbox_allocations where sandbox_id = ${sandboxId}`,
			).toEqual([before]);

			expect(await dispatchState(work)).toMatchObject({
				execution_status: "unknown",
			});
		},
	);

	it.each(["processing", "unknown"] as const)(
		"reads the registered Claude Paseo source for an original %s stop after rollback",
		async (executionStatus) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus,
				hostSessionRef: "original-paseo-host",
			});
			const policy = { ...sandboxPolicy, namespace: "agent-infra-preview-p2" };
			const sandbox = await prepared(work, false, policy);
			const pod = sandbox.resources.find((resource) => resource.kind === "Pod");
			if (!pod) throw new Error("Expected original Pod");
			const browser = {
				schemaVersion: 1,
				capabilityVersion: browserConformanceCapability.capabilityVersion,
				operations: browserConformanceCapability.operations,
				policy: browserConformanceCapability.policy,
			};
			const capabilities = {
				modelSelection: false,
				attachments: false,
				connection: false,
				resultFiles: false,
				supplementaryInstruction: false,
				browser,
			};
			const [allocation] = await client<
				{ image_digest: string; configuration_revision: number }[]
			>`select resource_policy->>'imageDigest' as image_digest,
				(resource_policy->>'configurationRevision')::int as configuration_revision
				from platform.session_sandbox_allocations where sandbox_id = ${sandbox.sandboxId}`;
			if (!allocation) throw new Error("Expected original allocation");
			const projection = sessionSandboxModelProjectionFixture({
				agentId: "agent-dispatch",
				configurationRevision: allocation.configuration_revision,
				imageDigest: allocation.image_digest,
				driver: "claude",
				templateId: "claude",
				transport: "paseo-sdk-pod",
				claudePaseoScope: { sha256: "a".repeat(64), validUntil: 2_000 },
			});
			await client`update platform.outbox_items set payload = jsonb_set(
				jsonb_set(
					jsonb_set(payload, '{deployment,runtimeManifest,capabilities}', ${client.json(capabilities)}::jsonb),
					'{deployment,registryAdmission,runtimeManifest,capabilities}', ${client.json(capabilities)}::jsonb
				),
				'{modelProjection}', ${client.json(projection)}::jsonb
			) where id = ${sandbox.itemId}`;
			await client`update platform.conversation_executions set
				managed_runtime_target = jsonb_build_object('registration',
					jsonb_build_object('podUid', 'original-workload-pod'), 'sessionPodUid', ${pod.uid}::text)
				where execution_id = ${work.executionId}`;
			await reviseConfiguration();
			await reverify();
			await seedStop(work);
			const store = sandboxStore(policy);
			try {
				const decision = await store.claim({
					schemaVersion: 1,
					itemId: `conversation:stop:${work.stopRequestId}`,
					workerId: "paseo-stop",
					leaseDurationMs: 30_000,
				});
				if (decision.outcome !== "claimed")
					throw new Error("Expected original stop claim");
				const saved = await store.readRuntimeState({ claim: decision.claim });
				expect(saved).toMatchObject({
					executionStatus,
					registeredRuntime: {
						sessionPodUid: pod.uid,
						hostPodUid: "original-workload-pod",
					},
					sandboxResource: {
						retainedPaseoSource: {
							sandbox: { sandboxId: sandbox.sandboxId },
							modelProjection: projection,
							deployment: {
								workloadRevision: 4,
								runtimeManifest: { capabilities: { browser } },
							},
						},
					},
				});
				expect(await dispatchState(work)).toMatchObject({
					execution_status: executionStatus,
				});
				const original = saved?.sandboxResource;
				const originalPolicy = original?.policy;
				if (!original || !originalPolicy)
					throw new Error("Expected original policy");
				const [revision] = await client<{ configuration_revision: string }[]>`
					select current_configuration_revision::text as configuration_revision
					from platform.agents where id = ${original.sandbox.agentId}`;
				expect(Number(revision?.configuration_revision)).toBeGreaterThan(
					originalPolicy.configurationRevision,
				);
				const scope = {
					...policy,
					databaseUrl,
					agentId: original.sandbox.agentId,
					imageDigest: originalPolicy.imageDigest,
					scope: { sha256: "a".repeat(64), validUntil: 2_000 },
				};
				expect(
					await readClaudePaseoWithdrawalSessionsV1({
						...scope,
						scope: { sha256: "b".repeat(64), validUntil: 3_000 },
					}),
				).toEqual([]);
				const originalHosts = await readClaudePaseoWithdrawalSessionsV1(scope);
				expect(originalHosts).toMatchObject([
					{
						registeredRuntime: {
							sessionPodUid: pod.uid,
							hostPodUid: "original-workload-pod",
						},
						state: {
							retainedPaseoSource: {
								sandbox: { sandboxId: sandbox.sandboxId },
							},
						},
					},
				]);
				await client`update platform.conversation_executions set managed_runtime_target =
					jsonb_set(managed_runtime_target, '{sessionPodUid}', '"different-pod"'::jsonb)
					where execution_id = ${work.executionId}`;
				await expect(
					readClaudePaseoWithdrawalSessionsV1(scope),
				).rejects.toThrow("CLAUDE_PASEO_WITHDRAWAL_UNAVAILABLE");
			} finally {
				await store.close();
			}
		},
	);

	/** A configuration change re-verifies the Workload at revision 7 while the
	 * management lifecycle stays at revision 4 (#1480). */
	async function reverify() {
		await client`update platform.workload_reconciliations set revision = 7, registered_pod_uid = 'managed-host-revision-7', state = state
			|| jsonb_build_object('revision', 7, 'verifiedRevision', 7)
			|| jsonb_build_object(
				'candidate', jsonb_set(state->'candidate', '{deployment,workloadRevision}', '7'::jsonb),
				'verified', jsonb_set(state->'verified', '{deployment,workloadRevision}', '7'::jsonb))
			where agent_id = 'agent-dispatch'`;
	}

	function upgrade(
		idleSandboxReclaimAfterMs?: number,
		sessionComputeCompatible?: typeof computeCompatible,
	) {
		return client.begin(async (transaction) => {
			// The Workload write-back already holds this Agent row lock.
			await transaction`select id from platform.agents where id = 'agent-dispatch' for update`;
			return persistSessionSandboxUpgradeIntents(transaction, {
				agentId: "agent-dispatch",
				workerId: "workload-worker",
				traceId: "upgrade-trace",
				requestId: "upgrade-request",
				sessionComputeCompatible,
				...(idleSandboxReclaimAfterMs === undefined
					? {}
					: { idleSandboxReclaimAfterMs }),
			});
		});
	}

	async function sandboxState(conversationId: string) {
		const [row] = await client`
			select a.desired_state, a.status, a.resource_fence::int as resource_fence,
				o.status as intent_status, o.payload
			from platform.session_sandbox_allocations a
			join platform.outbox_items o on o.scope_id = a.conversation_id
				and o.operation = 'conversation.sandbox.reconcile.v1'
			where a.conversation_id = ${conversationId}`;
		return row;
	}

	it("claims a new Sandbox with the verified approval for the selected ECI tuple", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
		const next = await prepared(work, false, sandboxPolicy);
		await client`update platform.session_sandbox_allocations
			set resource_policy = null, resource_observation = null, status = 'allocated', resource_fence = 0
			where conversation_id = ${work.conversationId}`;
		await client`update platform.outbox_items set status = 'pending' where id = ${next.itemId}`;
		let approved = false;
		const store = sandboxStore({
			...acsSandboxPolicy,
			selectCapacityResourceHash: ({ verified }) =>
				approved &&
				verified?.executionCapacity?.resourceConfigurationHash ===
					sandboxPolicy.resourceConfigurationHash
					? sandboxPolicy.resourceConfigurationHash
					: undefined,
			retainedCapacityCurrent: (hash) =>
				approved && hash === sandboxPolicy.resourceConfigurationHash,
		});
		const claimSandbox = (
			onWait?: (reason: SessionSandboxClaimWaitReasonV1) => void,
		) =>
			store.claimSandboxReconciliation(
				{
					schemaVersion: 1,
					itemId: next.itemId,
					workerId: "mixed-compute-worker",
					leaseDurationMs: 30_000,
				},
				onWait,
			);
		try {
			const reasons: SessionSandboxClaimWaitReasonV1[] = [];
			expect(await claimSandbox((reason) => reasons.push(reason))).toBeNull();
			expect(reasons).toEqual(["capacity_mismatch"]);
			approved = true;
			const claimed = await claimSandbox();
			expect(claimed).toMatchObject({
				sandbox: { sandboxId: next.sandboxId },
				policy: sandboxPolicy,
				resourceFence: 1,
			});
			if (!claimed) throw Error("Expected claim with approved ECI resources");
			expect(
				await store.prepareSandboxReconciliation({
					claim: claimed,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
		} finally {
			await store.close();
		}
	});

	it.each([
		["ECI", "ACS"],
		["ACS", "ECI"],
		["ECI", "ECI"],
	] as const)(
		"prepares a new Codex SDK Sandbox for %s → %s (#5688)",
		async (originalCompute, targetCompute) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
			});
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
			const next = await prepared(work);
			const [row] =
				await client`select state from platform.workload_reconciliations
			where agent_id = 'agent-dispatch'`;
			if (!row) throw new Error("Expected a verified Agent");
			const state = row.state;
			const { configuration } = state.verified;
			const eci: WorkloadExecutionCapacityV1 = state.verified.executionCapacity;
			const acs: WorkloadExecutionCapacityV1 = {
				...eci,
				resourceConfigurationHash: acsSandboxPolicy.resourceConfigurationHash,
				conformanceEvidenceHash: "a".repeat(64),
			};
			const originalCapacity = originalCompute === "ACS" ? acs : eci;
			const targetCapacity = targetCompute === "ACS" ? acs : eci;
			const modelProjection = sessionSandboxModelProjectionFixture({
				agentId: state.agentId,
				configurationRevision: configuration.revision,
				imageDigest: eci.imageDigest,
				templateId: "codex",
				transport: "paseo-sdk-pod",
			});
			const binding = modelProjection.standardTemplateBinding;
			const version = {
				...state.verified,
				executionCapacity: originalCapacity,
				modelProjection,
				configuration: {
					...configuration,
					source: { ...configuration.source, templateId: binding.templateId },
					modelConfiguration: {
						catalogRevision: modelProjection.catalogRevision,
						defaultOptionId: modelProjection.defaultOptionId,
						defaultReasoningLevel: modelProjection.defaultReasoningLevel,
						options: modelProjection.options.map(({ endpoint, ...option }) => ({
							...option,
							endpointId: endpoint.endpointId,
							credential:
								configuration.modelConfiguration.options[0].credential,
						})),
					},
				},
			};
			await client`update platform.workload_reconciliations set state =
			${client.json({ ...state, verified: version, candidate: version })}
			where agent_id = 'agent-dispatch'`;
			await client`update platform.session_sandbox_allocations
			set resource_policy = null, resource_observation = null, status = 'allocated', resource_fence = 0
			where conversation_id = ${work.conversationId}`;
			await client`update platform.outbox_items set status = 'pending',
				payload = jsonb_build_object('schemaVersion', 1, 'conversationId', ${work.conversationId}::text, 'sessionGeneration', 1)
				where id = ${next.itemId}`;
			const acsPolicy = {
				...workloadTestPolicy,
				sessionRuntimePlacement: {
					compute: "acs",
					architecture: "amd64",
				} as const,
			};
			const targetPolicy =
				targetCompute === "ACS" ? acsPolicy : workloadTestPolicy;
			const options = {
				policy: targetPolicy,
				executionCapacityProfiles: [eci, acs],
				templateModelBindings: [binding],
			};
			const reasons: SessionSandboxClaimWaitReasonV1[] = [];
			const request = {
				schemaVersion: 1 as const,
				itemId: next.itemId,
				workerId: randomUUID(),
				leaseDurationMs: 30_000,
			};
			if (originalCompute === "ECI" && targetCompute === "ACS") {
				const target = {
					resourceConfigurationHash: acs.resourceConfigurationHash,
					imageDigest: acs.imageDigest,
					sourceSha: "1".repeat(40),
					compute: "acs" as const,
				};
				const release = {
					revision: 4,
					sourceSha: target.sourceSha,
					receiptSha256: "2".repeat(64),
				};
				const installation: SessionRecoveryInstallationV1 = {
					clusterUid: randomUUID(),
					namespaceUid: randomUUID(),
					deployed: release,
					deploymentIdentity:
						"system:serviceaccount:agent-infra-deployer:production-deployer",
					scopes: [],
					configurationSha256: "3".repeat(64),
					observedAt: new Date().toISOString(),
					historyComplete: true,
					history: [
						{
							...target,
							releaseReceiptSha256: release.receiptSha256,
							capacityEvidenceSha256: "4".repeat(64),
							templateAdoptionSha256: "5".repeat(64),
						},
					],
				};
				const worker = {
					component: "platform-worker" as const,
					sha256: "6".repeat(64),
					podUid: randomUUID(),
					configurationSha256: "7".repeat(64),
					admissions: [target],
				};
				const closeObservation = startSessionRecoveryWriterObservationV1(
					client,
					{
						...worker,
						leaseOwner: request.workerId,
					},
					() => ({
						accepting: true,
						continuing: true,
						conversationAdmissions:
							sessionRecoveryConversationAdmissionsV1(options),
					}),
				);
				try {
					const reader = createPostgresSessionComputeRecoveryReaderV1(
						client,
						sandboxUserDirectory,
					);
					const recovery = await reader.read([target], installation, {
						pods: [worker],
						future: [],
						fenced: [],
					});
					expect(recovery.bindings).toEqual([
						{ ...target, allocation: "absent", writer: "present" },
					]);
				} finally {
					await closeObservation();
				}
				const before = await sandboxState(work.conversationId);
				for (const rejected of [
					{ executionCapacityProfiles: [eci] },
					{ executionCapacityProfiles: [eci, acs, acs] },
					{
						executionCapacityProfiles: [
							eci,
							{ ...acs, maximumConcurrentExecutions: 0 },
						],
					},
					{
						executionCapacityProfiles: [
							eci,
							{ ...acs, maximumConcurrentExecutions: 1 },
						],
					},
					{
						executionCapacityProfiles: [
							eci,
							{ ...acs, imageDigest: `sha256:${"9".repeat(64)}` },
						],
					},
					{
						executionCapacityProfiles: [
							eci,
							{ ...acs, resourceConfigurationHash: "9".repeat(64) },
						],
					},
					{
						executionCapacityProfiles: [
							{ ...eci, conformanceEvidenceHash: "9".repeat(64) },
							acs,
						],
					},
					{
						templateModelBindings: [{ ...binding, templateId: "codex-other" }],
					},
					{
						templateModelBindings: [
							{ ...binding, transport: "paseo-sdk" as const },
						],
					},
				]) {
					const rejecting = sandboxStore(
						createSessionSandboxWorkerPolicyV1({ ...options, ...rejected }),
					);
					try {
						expect(
							await rejecting.claimSandboxReconciliation(request, (reason) =>
								reasons.push(reason),
							),
						).toBeNull();
						expect(reasons.splice(0)).toEqual(["capacity_mismatch"]);
						expect(await sandboxState(work.conversationId)).toEqual(before);
					} finally {
						await rejecting.close();
					}
				}
			}
			const store = sandboxStore(createSessionSandboxWorkerPolicyV1(options));
			const otherWorker = sandboxStore(
				createSessionSandboxWorkerPolicyV1({
					...options,
					policy: targetCompute === "ACS" ? workloadTestPolicy : acsPolicy,
				}),
			);
			try {
				const claimed = await store.claimSandboxReconciliation(
					request,
					(reason) => reasons.push(reason),
				);
				expect(reasons).toEqual([]);
				expect(claimed).toMatchObject({
					sandbox: { sandboxId: next.sandboxId, generation: 1 },
					policy: {
						resourceConfigurationHash: targetCapacity.resourceConfigurationHash,
					},
					resourceFence: 1,
					modelProjection,
				});
				if (!claimed) throw Error("Expected claim with approved ACS resources");
				expect(
					await store.prepareSandboxReconciliation({
						claim: claimed,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				const replacement = { ...request, workerId: "other-worker" };
				expect(
					await otherWorker.claimSandboxReconciliation(replacement),
				).toBeNull();
				await client`update platform.outbox_items set lease_expires_at = now() - interval '1 second'
				where id = ${next.itemId}`;
				const repeated =
					await otherWorker.claimSandboxReconciliation(replacement);
				expect(repeated).toMatchObject({
					sandbox: claimed.sandbox,
					policy: claimed.policy,
					resourceFence: claimed.resourceFence,
					authorization: claimed.authorization,
					modelProjection,
				});
				const [retained] =
					await client`select state->'verified'->'executionCapacity' as capacity
				from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
				expect(retained?.capacity).toEqual(originalCapacity);
			} finally {
				await Promise.all([store.close(), otherWorker.close()]);
			}
		},
		30_000,
	);

	it("requires the original ACS capacity when an ECI Worker reclaims a stored ACS allocation (#5192)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
		const [verified] =
			await client`select state->'verified'->'executionCapacity' as capacity
			from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		if (!verified) throw new Error("Expected a verified ECI approval");
		const { capacity } = verified;
		const original = await prepared(work, false, acsSandboxPolicy);
		await client`update platform.outbox_items set status = 'pending' where id = ${original.itemId}`;
		const acs = {
			...capacity,
			resourceConfigurationHash: acsSandboxPolicy.resourceConfigurationHash,
			conformanceEvidenceHash: "a".repeat(64),
		};
		const claim = async (profiles: (typeof acs)[]) => {
			const store = sandboxStore(
				createSessionSandboxWorkerPolicyV1({
					policy: workloadTestPolicy,
					executionCapacityProfiles: profiles,
				}),
			);
			const reasons: SessionSandboxClaimWaitReasonV1[] = [];
			try {
				return {
					claim: await store.claimSandboxReconciliation(
						{
							schemaVersion: 1,
							itemId: original.itemId,
							workerId: "rollback-worker",
							leaseDurationMs: 30_000,
						},
						(reason) => reasons.push(reason),
					),
					reasons,
				};
			} finally {
				await store.close();
			}
		};
		const before = await sandboxState(work.conversationId);
		for (const mismatched of [
			[],
			[{ ...acs, imageDigest: `sha256:${"a".repeat(64)}` }],
			[{ ...acs, maximumConcurrentExecutions: 1 }],
		]) {
			expect(await claim([capacity, ...mismatched])).toEqual({
				claim: null,
				reasons: ["capacity_mismatch"],
			});
			expect(await sandboxState(work.conversationId)).toEqual(before);
		}
		expect(await claim([capacity, acs])).toMatchObject({
			claim: {
				sandbox: { sandboxId: original.sandboxId, generation: 1 },
				policy: acsSandboxPolicy,
				resourceFence: 1,
				previousObservation: { resources: original.resources },
			},
			reasons: [],
		});
	});

	it.each(["eci", "acs"] as const)(
		"keeps old %s and new target Sessions under the same Agent capacity (#4796)",
		async (compute) => {
			const work = await seed();
			const newWork = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
			});
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
			const originalPolicy =
				compute === "eci" ? sandboxPolicy : acsSandboxPolicy;
			const targetPolicy = compute === "eci" ? acsSandboxPolicy : sandboxPolicy;
			const original = await prepared(work, false, originalPolicy);
			const next = await prepared(newWork, false, targetPolicy);
			await client`update platform.session_sandbox_allocations
			set resource_policy = null, resource_observation = null, status = 'allocated', resource_fence = 0
			where conversation_id = ${newWork.conversationId}`;
			await client`update platform.outbox_items set status = 'pending' where id in (${next.itemId}, ${original.itemId})`;
			const { store: leaseStore, decision } = await claim(work.itemId);
			let oldCapacityApproved = true;
			const retainedCapacityCurrent: NonNullable<
				SessionSandboxWorkerPolicyV1["retainedCapacityCurrent"]
			> = (retained, verified) =>
				oldCapacityApproved &&
				retained === originalPolicy.resourceConfigurationHash &&
				computeCompatible(retained, verified.resourceConfigurationHash);
			const store = sandboxStore({ ...targetPolicy, retainedCapacityCurrent });
			const oldWorker = sandboxStore({
				...originalPolicy,
				retainedCapacityCurrent,
			});
			try {
				if (decision.outcome !== "claimed")
					throw new Error("Expected dispatch claim");
				const input = { claim: decision.claim };
				expect(
					(await store.readRuntimeState(input))?.sandboxResource,
				).toMatchObject({
					status: "ready",
					sandbox: { sandboxId: original.sandboxId },
					policy: originalPolicy,
					resourceFence: 1,
				});
				const oldWorkerResource = (await oldWorker.readRuntimeState(input))
					?.sandboxResource;
				expect(oldWorkerResource?.sandbox.sandboxId).toBe(original.sandboxId);
				oldCapacityApproved = false;
				expect(
					(await store.readRuntimeState(input))?.sandboxResource,
				).toBeNull();
				const before = await sandboxState(work.conversationId);
				const reasons: SessionSandboxClaimWaitReasonV1[] = [];
				expect(
					await oldWorker.claimSandboxReconciliation(
						{
							schemaVersion: 1,
							itemId: original.itemId,
							workerId: "old-worker",
							leaseDurationMs: 30_000,
						},
						(reason) => reasons.push(reason),
					),
				).toBeNull();
				expect(reasons).toEqual(["capacity_mismatch"]);
				expect(await sandboxState(work.conversationId)).toEqual(before);
				oldCapacityApproved = true;
				expect(
					await store.prepareRuntimeDispatch({
						...input,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				const claimReconcile = (itemId: string) =>
					store.claimSandboxReconciliation({
						schemaVersion: 1,
						itemId,
						workerId: "transition-worker",
						leaseDurationMs: 30_000,
					});
				const retained = await claimReconcile(original.itemId);
				expect(retained).toMatchObject({
					sandbox: { sandboxId: original.sandboxId },
					policy: originalPolicy,
					resourceFence: 1,
					previousObservation: { resources: original.resources },
				});
				if (!retained) throw new Error("Expected reconciliation claim");
				expect(
					await store.prepareSandboxReconciliation({
						claim: retained,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(
					await store.recordSandboxObservation({
						claim: retained,
						observation: { status: "ready", resources: original.resources },
					}),
				).toBe("committed");
				expect(await claimReconcile(next.itemId)).toMatchObject({
					sandbox: { sandboxId: next.sandboxId },
					policy: targetPolicy,
					resourceFence: 1,
				});
				await client`update platform.conversation_executions set status = 'completed' where execution_id = ${work.executionId}`;
				await client`update platform.outbox_items set status = 'succeeded', lease_owner = null, lease_expires_at = null where id = ${work.itemId}`;
				const beforeIdle = await sandboxState(work.conversationId);
				expect(await upgrade(undefined, computeCompatible)).toBe(0);
				expect(await sandboxState(work.conversationId)).toEqual(beforeIdle);
			} finally {
				await Promise.all([
					leaseStore.close(),
					store.close(),
					oldWorker.close(),
				]);
			}
		},
	);

	it("keeps the accepted original Session route for recovery and stop after capacity withdrawal (#4796)", async () => {
		const work = await seed();
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
		const original = await prepared(work, false, sandboxPolicy);
		await client`update platform.workload_reconciliations set state =
			jsonb_set(jsonb_set(state, '{verified,executionCapacity,resourceConfigurationHash}', to_jsonb(${acsSandboxPolicy.resourceConfigurationHash}::text)), '{candidate,executionCapacity,resourceConfigurationHash}', to_jsonb(${acsSandboxPolicy.resourceConfigurationHash}::text))
			where agent_id = 'agent-dispatch'`;
		let approved = true;
		const store = sandboxStore({
			...acsSandboxPolicy,
			sessionComputeCompatible: computeCompatible,
			retainedCapacityCurrent: (retained, verified) =>
				approved &&
				computeCompatible(retained, verified.resourceConfigurationHash),
		});
		const claimItem = (itemId: string) =>
			store.claim({
				schemaVersion: 1,
				itemId,
				workerId: "continuity-worker",
				leaseDurationMs: 30_000,
			});
		try {
			const first = await claimItem(work.itemId);
			if (first.outcome !== "claimed")
				throw new Error("Expected original dispatch claim");
			const active = { claim: first.claim, leaseDurationMs: 30_000 };
			approved = false;
			expect(await store.prepareRuntimeDispatch(active)).toBe("sandbox_wait");
			approved = true;
			expect(await store.prepareRuntimeDispatch(active)).toBe(true);
			approved = false;
			expect(
				(await store.readRuntimeState({ claim: first.claim }))?.sandboxResource,
			).toBeNull();
			approved = true;
			expect(
				await store.recordRuntimeResponse({
					claim: first.claim,
					hostSessionRef: "original-accepted-host",
					originalOperationAccepted: true,
					transition: {
						executionStatus: "processing",
						conversationStatus: "active",
					},
				}),
			).toBe(true);
			const before = await store.readRuntimeState({ claim: first.claim });
			expect(before?.sandboxResource).toMatchObject({
				sandbox: { sandboxId: original.sandboxId },
				policy: sandboxPolicy,
				resourceFence: 1,
				observation: { resources: original.resources },
			});
			expect(
				await store.retry({
					claim: first.claim,
					retryDelayMs: 0,
					errorCode: "RUNTIME_UNAVAILABLE",
					transition: {},
				}),
			).toBe(true);
			approved = false;
			const recovery = await claimItem(work.itemId);
			if (recovery.outcome !== "claimed")
				throw new Error("Expected recovery claim");
			const recovered = await store.readRuntimeState({ claim: recovery.claim });
			expect(recovered).toMatchObject({
				hostSessionRef: "original-accepted-host",
				originalOperationDigest: before?.originalOperationDigest,
				sandboxResource: before?.sandboxResource,
			});
			await seedStop(work);
			const stop = await claimItem(`conversation:stop:${work.stopRequestId}`);
			if (stop.outcome !== "claimed")
				throw new Error("Expected original stop claim");
			expect(await store.readRuntimeState({ claim: stop.claim })).toMatchObject(
				{
					stopPending: true,
					hostSessionRef: "original-accepted-host",
					originalOperationDigest: before?.originalOperationDigest,
					sandboxResource: before?.sandboxResource,
				},
			);
		} finally {
			await store.close();
		}
	});

	it("does not let an incompatible Worker lease or mutate a ready allocation (#4796)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
		values ('agent-dispatch', 'actor-dispatch', now())`;
		const original = await prepared(work);
		await client`update platform.outbox_items set status = 'pending' where id = ${original.itemId}`;
		const incompatible = sandboxStore({
			...sandboxPolicy,
			resourceConfigurationHash: "b".repeat(64),
		});
		const originalWorker = sandboxStore();
		const snapshot = async () => ({
			allocation:
				await client`select * from platform.session_sandbox_allocations where conversation_id = ${work.conversationId}`,
			intent:
				await client`select * from platform.outbox_items where id = ${original.itemId}`,
		});
		const request = {
			schemaVersion: 1 as const,
			itemId: original.itemId,
			workerId: "transition-worker",
			leaseDurationMs: 30_000,
		};
		try {
			const before = await snapshot();
			const reasons: SessionSandboxClaimWaitReasonV1[] = [];
			expect(
				await incompatible.claimSandboxReconciliation(request, (reason) =>
					reasons.push(reason),
				),
			).toBeNull();
			expect(reasons).toEqual(["capacity_mismatch"]);
			expect(await snapshot()).toEqual(before);
			expect(
				await originalWorker.claimSandboxReconciliation(request),
			).toMatchObject({
				sandbox: { sandboxId: original.sandboxId },
				policy: sandboxPolicy,
				resourceFence: 1,
			});
		} finally {
			await Promise.all([incompatible.close(), originalWorker.close()]);
		}
	});

	it.each(["eci", "acs"] as const)(
		"keeps the original ready %s Session when the Worker changes its default compute (#4796)",
		async (compute) => {
			const work = await seed();
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
			const originalPolicy =
				compute === "eci" ? sandboxPolicy : acsSandboxPolicy;
			const targetPolicy = compute === "eci" ? acsSandboxPolicy : sandboxPolicy;
			const original = await prepared(work, false, originalPolicy);
			const { store, decision } = await claim(work.itemId);
			const originalReader = sandboxStore(originalPolicy);
			const targetReader = sandboxStore({
				...targetPolicy,
				retainedCapacityCurrent: (retained) =>
					retained === originalPolicy.resourceConfigurationHash,
			});
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				const input = { claim: decision.claim };
				const before = await originalReader.readRuntimeState(input);
				expect(before?.sandboxResource).toMatchObject({
					status: "ready",
					sandbox: { sandboxId: original.sandboxId },
					policy: originalPolicy,
				});
				const after = await targetReader.readRuntimeState(input);
				expect(after?.sandboxResource).toEqual(before?.sandboxResource);
				expect(
					await targetReader.prepareRuntimeDispatch({
						claim: decision.claim,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
			} finally {
				await Promise.all([
					store.close(),
					originalReader.close(),
					targetReader.close(),
				]);
			}
		},
	);

	it.each(["eci", "acs"] as const)(
		"reconciles the original %s Session policy after a Worker compute default change (#4796)",
		async (compute) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
			});
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
			const originalPolicy =
				compute === "eci" ? sandboxPolicy : acsSandboxPolicy;
			const targetPolicy = compute === "eci" ? acsSandboxPolicy : sandboxPolicy;
			const original = await prepared(work, false, originalPolicy);
			await client`update platform.outbox_items set status = 'pending' where id = ${original.itemId}`;
			const store = sandboxStore({
				...targetPolicy,
				retainedCapacityCurrent: (retained) =>
					retained === originalPolicy.resourceConfigurationHash,
			});
			try {
				const claimed = await store.claimSandboxReconciliation({
					schemaVersion: 1,
					itemId: original.itemId,
					workerId: "acs-worker",
					leaseDurationMs: 30_000,
				});
				expect(claimed).toMatchObject({
					purpose: "prepare",
					sandbox: { sandboxId: original.sandboxId },
					policy: originalPolicy,
					resourceFence: 1,
				});
				if (!claimed) throw new Error("Expected original Sandbox claim");
				expect(
					await store.prepareSandboxReconciliation({
						claim: { ...claimed, deliveryFence: claimed.deliveryFence + 1 },
						leaseDurationMs: 30_000,
					}),
				).toBe(false);
				expect(
					await store.prepareSandboxReconciliation({
						claim: claimed,
						leaseDurationMs: 30_000,
					}),
				).toBe(true);
				expect(
					await store.recordSandboxObservation({
						claim: claimed,
						observation: { status: "ready", resources: original.resources },
					}),
				).toBe("committed");
				expect(await upgrade()).toBe(0);
			} finally {
				await store.close();
			}
		},
	);

	it.each(["eci", "acs"] as const)(
		"uses the approved target %s policy for a new Session allocation (#4796)",
		async (compute) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
			});
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
			const targetPolicy = compute === "eci" ? sandboxPolicy : acsSandboxPolicy;
			const allocation = await prepared(work, false, targetPolicy);
			await client`update platform.session_sandbox_allocations
			set resource_policy = null, resource_observation = null, status = 'allocated', resource_fence = 0
			where conversation_id = ${work.conversationId}`;
			await client`update platform.outbox_items set status = 'pending' where id = ${allocation.itemId}`;
			const store = sandboxStore(targetPolicy);
			try {
				expect(
					await store.claimSandboxReconciliation({
						schemaVersion: 1,
						itemId: allocation.itemId,
						workerId: "target-worker",
						leaseDurationMs: 30_000,
					}),
				).toMatchObject({
					purpose: "prepare",
					sandbox: { sandboxId: allocation.sandboxId },
					policy: targetPolicy,
					resourceFence: 1,
				});
			} finally {
				await store.close();
			}
		},
	);

	it.each([
		["resourceConfigurationHash", acsSandboxPolicy.resourceConfigurationHash],
		["namespace", "other-sandboxes"],
	])(
		"rejects original Session %s drift after a Worker compute default change (#4796)",
		async (field, value) => {
			const work = await seed();
			await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now())`;
			const original = await prepared(work);
			const { store: leaseStore, decision } = await claim(work.itemId);
			const store = sandboxStore({
				...acsSandboxPolicy,
				retainedCapacityCurrent: (retained) =>
					retained === sandboxPolicy.resourceConfigurationHash,
			});
			try {
				if (decision.outcome !== "claimed") throw new Error("Expected claim");
				const input = { claim: decision.claim };
				expect(
					(await store.readRuntimeState(input))?.sandboxResource,
				).toMatchObject({ status: "ready" });
				await client`update platform.session_sandbox_allocations
				set resource_policy = resource_policy || ${client.json({ [field]: value })}::jsonb
				where conversation_id = ${work.conversationId}`;
				expect(
					(await store.readRuntimeState(input))?.sandboxResource,
				).toBeNull();
				await client`update platform.outbox_items set status = 'pending' where id = ${original.itemId}`;
				expect(
					await store.claimSandboxReconciliation({
						schemaVersion: 1,
						itemId: original.itemId,
						workerId: "drift-worker",
						leaseDurationMs: 30_000,
					}),
				).toBeNull();
			} finally {
				await Promise.all([leaseStore.close(), store.close()]);
			}
		},
	);

	it("rediscovers a replaced Core Pod after the final Turn without another dispatch (#4520)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const sandbox = await prepared(work, true);
		await client`update platform.outbox_items set status = 'succeeded' where id = ${work.itemId}`;
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: { ...sandboxPolicy, namespace: "ack-community-m1-4405" },
		});
		try {
			expect(await store.findDispatchable({ limit: 10 })).toEqual([]);
			const read = vi.fn(async () => true);
			// Independent polls share the durable appointment for this same Pod.
			const probes = await Promise.all([
				store.probeReadyCoreSandboxPod(read),
				store.probeReadyCoreSandboxPod(read),
			]);
			expect(read).toHaveBeenCalledTimes(1);
			expect(probes.sort()).toEqual([false, true]);
			expect(await sandboxState(work.conversationId)).toMatchObject({
				intent_status: "pending",
			});
			expect(await store.findDispatchable({ limit: 10 })).toEqual([
				{
					itemId: sandbox.itemId,
					operation: "conversation.sandbox.reconcile.v1",
				},
			]);
			expect(read.mock.calls[0]).toMatchObject([
				{
					sessionId: work.conversationId,
					pod: { uid: `${sandbox.sandboxId}-Pod` },
					sandbox: { uid: `${sandbox.sandboxId}-Sandbox` },
				},
			]);
			expect(
				await client`select execution_id,status from platform.conversation_executions`,
			).toEqual([{ execution_id: work.executionId, status: "completed" }]);
		} finally {
			await store.close();
		}
	});

	it("ignores a late Core Pod read after another probe takes over (#4520)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const { itemId } = await prepared(work, true);
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: { ...sandboxPolicy, namespace: "ack-community-m1-4405" },
		});
		try {
			const currentRead = vi.fn(async () => false);
			const reopened = await store.probeReadyCoreSandboxPod(async () => {
				// Expire the appointment while the first Pod read is still outstanding.
				await client`update platform.outbox_items set available_at = now() where id = ${itemId}`;
				await store.probeReadyCoreSandboxPod(currentRead);
				return true;
			});
			expect(currentRead).toHaveBeenCalledTimes(1);
			expect(reopened).toBe(false);
			expect(await sandboxState(work.conversationId)).toMatchObject({
				intent_status: "succeeded",
			});
		} finally {
			await store.close();
		}
	});

	it("does not reopen a Core intent after a newer resource observation wins (#4520)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await prepared(work, true);
		await client`update platform.outbox_items set status = 'succeeded' where id = ${work.itemId}`;
		const store = new PostgresConversationDispatchStoreV1({
			databaseUrl,
			sandboxPolicy: { ...sandboxPolicy, namespace: "ack-community-m1-4405" },
		});
		try {
			const read = vi.fn(async () => {
				await client`update platform.session_sandbox_allocations
					set resource_observation = jsonb_set(resource_observation, '{resources,1,uid}', '"replacement-pod"'::jsonb)
					where conversation_id = ${work.conversationId}`;
				return true;
			});
			expect(await store.probeReadyCoreSandboxPod(read)).toBe(false);
			expect(await sandboxState(work.conversationId)).toMatchObject({
				intent_status: "succeeded",
			});
		} finally {
			await store.close();
		}
	});

	it.each(["submitted", "waiting"] as const)(
		"does not let an unsent %s Turn block its own upgrade drain with a retained Host ref (#4266)",
		async (status) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: status,
				executionFence: 2,
			});
			const sandbox = await prepared(work);
			await client`update platform.conversations set host_session_ref='retained-host' where id=${work.conversationId}`;
			await client`update platform.outbox_items set status='processing',delivery_fence=2,lease_owner='turn-worker',lease_expires_at=clock_timestamp()+interval '30 seconds' where id=${work.itemId}`;
			await reverify();
			expect(await upgrade()).toBe(1);
			const store = sandboxStore();
			try {
				expect(
					await store.claimSandboxReconciliation({
						schemaVersion: 1,
						itemId: sandbox.itemId,
						workerId: "drain-worker",
						leaseDurationMs: 30_000,
					}),
				).toMatchObject({ purpose: "drain", drainComputeAllowed: true });
			} finally {
				await store.close();
			}
		},
	);

	it.each([false, true])(
		"retains required terminal control work without extending historical metadata-only occupancy (metadata=%s, #4266)",
		async (metadata) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
				executionFence: 3,
				hostSessionRef: "original-host",
			});
			const sandbox = await prepared(work);
			await client`update platform.conversation_executions set last_runtime_cursor='original-cursor' where execution_id=${work.executionId}`;
			if (metadata)
				await client`update platform.outbox_items set payload=jsonb_set(payload,'{metadataRecovery}',${client.json({ id: "metadata-control-test", requestedAt: Date.now(), originalStatus: "succeeded" })}::jsonb) where id=${work.itemId}`;
			await reverify();
			expect(await upgrade()).toBe(1);
			const store = sandboxStore();
			const request = {
				schemaVersion: 1 as const,
				itemId: sandbox.itemId,
				workerId: "control-drain-test",
				leaseDurationMs: 30_000,
			};
			try {
				const drain = await store.claimSandboxReconciliation(request);
				expect(drain).toMatchObject({
					purpose: "drain",
					drainComputeAllowed: metadata,
				});
				await client`update platform.outbox_items set status='succeeded' where id=${work.itemId}`;
				await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second' where id=${sandbox.itemId}`;
				const settled = await store.claimSandboxReconciliation(request);
				expect(settled).toMatchObject({
					purpose: "drain",
					drainComputeAllowed: true,
				});
			} finally {
				await store.close();
			}
		},
	);

	it.each(["pending", "unavailable", "complete"] as const)(
		"Files4266archive keeps unproved control occupancy after archive outbox close (%s)",
		async (status) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: "completed",
				executionFence: 3,
				hostSessionRef: "original-host",
			});
			const sandbox = await prepared(work);
			await client`update platform.outbox_items set status='failed' where id=${work.itemId}`;
			await client`insert into platform.audit_events (id,trace_id,actor_type,actor_id,action,target_type,target_id,agent_id,outcome,details)
			values (${`conversation.archive:${work.executionId}:0000000000000001`},'archive-test','system','worker','conversation.archive.observed','execution',${work.executionId},'agent-dispatch','failed',${client.json({ binding: { generation: 1, executionFence: 3 }, archive: { schemaVersion: 1, ref: "archive", revision: 1, status, startedAtMs: 1000, deadlineAtMs: 2000, lastProgressAtMs: null, cursor: null, acknowledgedCursor: null } })})`;
			await reverify();
			expect(await upgrade()).toBe(1);
			const store = sandboxStore();
			try {
				expect(
					await store.claimSandboxReconciliation({
						schemaVersion: 1,
						itemId: sandbox.itemId,
						workerId: "archive-drain",
						leaseDurationMs: 30000,
					}),
				).toMatchObject({
					purpose: "drain",
					drainComputeAllowed: status === "complete",
				});
			} finally {
				await store.close();
			}
		},
	);

	it("keeps an idle Sandbox current after a channel-only configuration revision (ADR-0028)", async () => {
		const idle = await seed("conversation.turn.submit.v1", {
			executionFence: 2,
		});
		const idleSandbox = await prepared(idle);
		const before = await sandboxState(idle.conversationId);
		await reviseConfiguration();
		// No upgrade intent: the policy still binds the current Runtime revision.
		await expect(upgrade()).resolves.toBe(0);
		expect(await sandboxState(idle.conversationId)).toEqual(before);
		expect(
			await client`select 1 from platform.audit_events where action = 'conversation.sandbox.upgrade_requested'`,
		).toHaveLength(0);
		await expect(
			client.begin((transaction) =>
				readSessionSandboxRuntimeState(
					transaction,
					{
						schemaVersion: 1,
						sandboxId: idleSandbox.sandboxId,
						sessionId: idle.conversationId,
						agentId: "agent-dispatch",
						principal: { kind: "user", id: "actor-dispatch" },
						channelId: "web",
						generation: 1,
						resourceName: `sandbox-${idleSandbox.sandboxId}`,
						workspaceScope: idleSandbox.sandboxId,
					},
					sandboxPolicy,
				),
			),
		).resolves.toMatchObject({
			status: "ready",
			policy: { configurationRevision: 4 },
		});
	});

	it("writes one upgrade intent per idle stale Sandbox and leaves busy or current ones alone", async () => {
		// A claimed Turn waiting for the Sandbox already carries a delivery fence.
		const idle = await seed("conversation.turn.submit.v1", {
			executionFence: 2,
		});
		const processing = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
		});
		const unknown = await seed("conversation.turn.submit.v1", {
			executionStatus: "unknown",
		});
		const idleSandbox = await prepared(idle);
		await prepared(processing);
		await prepared(unknown);
		const [before] =
			await client`select resource_policy from platform.session_sandbox_allocations where conversation_id = ${idle.conversationId}`;

		await expect(upgrade()).resolves.toBe(0);
		await reverify();
		await expect(upgrade()).resolves.toBe(1);

		const state = await sandboxState(idle.conversationId);
		expect(state).toMatchObject({
			desired_state: "stopped",
			status: "unavailable",
			resource_fence: 2,
			intent_status: "pending",
			payload: {
				schemaVersion: 1,
				conversationId: idle.conversationId,
				sessionGeneration: 1,
				lifecycle: {
					schemaVersion: 1,
					reason: "upgrade",
					authority: {
						kind: "management",
						applicationId: "application-agent-dispatch",
						managementRevision: 1,
						managementFence: 4,
						workloadRevision: 4,
						targetDesiredState: "running",
					},
					source: {
						resourceFence: 1,
						policy: before!.resource_policy,
						observation: { status: "ready", resources: idleSandbox.resources },
					},
					stopReceipt: null,
				},
				deployment: expect.objectContaining({ workloadRevision: 4 }),
			},
		});
		for (const busy of [processing, unknown])
			expect(await sandboxState(busy.conversationId)).toMatchObject({
				desired_state: "running",
				status: "ready",
				resource_fence: 1,
				intent_status: "succeeded",
			});
		expect(
			await client`select actor_type, actor_id, target_id, details from platform.audit_events where action = 'conversation.sandbox.upgrade_requested'`,
		).toEqual([
			{
				actor_type: "system",
				actor_id: "workload-worker",
				target_id: idleSandbox.sandboxId,
				details: {
					conversationId: idle.conversationId,
					reason: "upgrade",
					sourceResourceFence: 1,
					resourceFence: 2,
				},
			},
		]);
		// A periodic write-back never re-plans an unfinished upgrade.
		await expect(upgrade()).resolves.toBe(0);
		expect(await sandboxState(idle.conversationId)).toEqual(state);
		// Once the busy Session settles, the next write-back upgrades it.
		await client`update platform.conversation_executions set status = 'completed' where execution_id = ${processing.executionId}`;
		await expect(upgrade()).resolves.toBe(1);
		expect(await sandboxState(processing.conversationId)).toMatchObject({
			desired_state: "stopped",
			intent_status: "pending",
		});
		expect(await sandboxState(unknown.conversationId)).toMatchObject({
			desired_state: "running",
			intent_status: "succeeded",
		});
	});

	it("stops a terminal idle Sandbox and only resumes it when a new message arrives", async () => {
		const reclaimed = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const waiting = await seed("conversation.turn.submit.v1", {
			executionStatus: "waiting",
		});
		const unknown = await seed("conversation.turn.submit.v1", {
			executionStatus: "unknown",
		});
		await prepared(reclaimed);
		await prepared(waiting);
		await prepared(unknown);
		await client`
			update platform.conversations
			set updated_at = clock_timestamp() - interval '31 minutes'
			where id in (${reclaimed.conversationId}, ${waiting.conversationId}, ${unknown.conversationId})`;

		await expect(upgrade(30 * 60 * 1000)).resolves.toBe(1);
		expect(await sandboxState(reclaimed.conversationId)).toMatchObject({
			desired_state: "stopped",
			status: "unavailable",
			intent_status: "pending",
			payload: {
				lifecycle: { reason: "idle_reclaim", resumeRequested: false },
			},
		});
		for (const protectedConversation of [waiting, unknown])
			expect(
				await sandboxState(protectedConversation.conversationId),
			).toMatchObject({
				desired_state: "running",
				status: "ready",
				intent_status: "succeeded",
			});

		await client.begin((transaction) =>
			requestSessionSandboxResume(
				transaction,
				reclaimed.conversationId,
				new Date(),
			),
		);
		expect(await sandboxState(reclaimed.conversationId)).toMatchObject({
			desired_state: "stopped",
			intent_status: "pending",
			payload: { lifecycle: { reason: "idle_reclaim", resumeRequested: true } },
		});
	});

	/** #3987 reopens the settled intent after a Turn found its live route gone. */
	async function claimReopened(
		store: PostgresConversationDispatchStoreV1,
		itemId: string,
	) {
		// The prepare authority is captured for the Sandbox principal, an Owner here.
		await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
			values ('agent-dispatch', 'actor-dispatch', now()) on conflict do nothing`;
		await client`update platform.outbox_items set status = 'pending',
			available_at = clock_timestamp() where id = ${itemId}`;
		const claim = await store.claimSandboxReconciliation({
			schemaVersion: 1,
			itemId,
			workerId: "lost-pod-worker",
			leaseDurationMs: 30_000,
		});
		if (!claim) throw new Error("Expected Sandbox claim");
		return claim;
	}

	it("drains a ready Sandbox whose Pod was lost and resumes it at once (#3985)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "submitted",
		});
		const lost = await prepared(work);
		const store = sandboxStore();
		try {
			const claim = await claimReopened(store, lost.itemId);
			// A Sandbox never reclaimed before has no lifecycle: an ordinary prepare.
			expect(claim).toMatchObject({ purpose: "prepare", resourceFence: 1 });
			expect(claim.lifecycle ?? null).toBeNull();
			expect(
				await store.recordSandboxObservation({
					claim,
					observation: {
						status: "unknown",
						failureCode: "sandbox.pod_lost",
						resources: lost.resources,
					},
				}),
			).toBe("committed");
			expect(await sandboxState(work.conversationId)).toMatchObject({
				desired_state: "stopped",
				status: "unavailable",
				resource_fence: 2,
				intent_status: "pending",
				payload: {
					lifecycle: {
						reason: "idle_reclaim",
						resumeRequested: true,
						stopReceipt: null,
						source: {
							resourceFence: 1,
							observation: { status: "ready", resources: lost.resources },
						},
					},
				},
			});
			expect(
				await client`select actor_id, target_id, details from platform.audit_events where action = 'conversation.sandbox.lost_pod_recovery_requested'`,
			).toEqual([
				{
					actor_id: "lost-pod-worker",
					target_id: lost.sandboxId,
					details: {
						conversationId: work.conversationId,
						reason: "pod_lost",
						sourceResourceFence: 1,
						resourceFence: 2,
					},
				},
			]);
			// The next claim drains the recorded source; the Turn holds no Sandbox work.
			const drain = await store.claimSandboxReconciliation({
				schemaVersion: 1,
				itemId: lost.itemId,
				workerId: "lost-pod-worker",
				leaseDurationMs: 30_000,
			});
			expect(drain).toMatchObject({
				purpose: "drain",
				drainComputeAllowed: true,
				lifecycle: { reason: "idle_reclaim", resumeRequested: true },
			});
		} finally {
			await store.close();
		}
	});

	it("keeps a lost-Pod Sandbox running while an execution may still occupy it, then recovers once it settles (#3985)", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
		});
		const lost = await prepared(work);
		const store = sandboxStore();
		try {
			const claim = await claimReopened(store, lost.itemId);
			expect(
				await store.recordSandboxObservation({
					claim,
					observation: {
						status: "unknown",
						failureCode: "sandbox.pod_lost",
						resources: lost.resources,
					},
				}),
			).toBe("unknown");
			// Resource absence never frees a possibly active Execution (ADR 0023).
			expect(await sandboxState(work.conversationId)).toMatchObject({
				desired_state: "running",
				status: "unknown",
				resource_fence: 1,
				intent_status: "retry_scheduled",
			});
			expect(
				(await sandboxState(work.conversationId))?.payload.lifecycle,
			).toBeUndefined();
			expect(
				await client`select 1 from platform.audit_events where action = 'conversation.sandbox.lost_pod_recovery_requested'`,
			).toHaveLength(0);
			// The fallback keeps the recorded ready source, so recovery proceeds once the
			// execution settles and the Worker reports the lost Pod again.
			await client`update platform.conversation_executions set status = 'completed'
				where execution_id = ${work.executionId}`;
			const retried = await claimReopened(store, lost.itemId);
			expect(
				await store.recordSandboxObservation({
					claim: retried,
					observation: {
						status: "unknown",
						failureCode: "sandbox.pod_lost",
						resources: lost.resources,
					},
				}),
			).toBe("committed");
			expect(await sandboxState(work.conversationId)).toMatchObject({
				desired_state: "stopped",
				status: "unavailable",
				resource_fence: 2,
				intent_status: "pending",
				payload: {
					lifecycle: {
						reason: "idle_reclaim",
						resumeRequested: true,
						source: {
							observation: { status: "ready", resources: lost.resources },
						},
					},
				},
			});
		} finally {
			await store.close();
		}
	});

	/** 把所属 Agent 的 Workload 置为失败（Pod 健康检查失败），verified 部署保留。 */
	async function failAgentWorkload() {
		await client`update platform.workload_reconciliations set state = state
			|| jsonb_build_object('phase', 'failed', 'failureCode', 'health_check_failed')
			where agent_id = 'agent-dispatch'`;
	}

	async function ageConversations(...conversationIds: string[]) {
		await client`
			update platform.conversations
			set updated_at = clock_timestamp() - interval '31 minutes'
			where id in ${client(conversationIds)}`;
	}

	it("reclaims an idle settled Sandbox while its Agent Workload has failed (#2239)", async () => {
		const reclaimed = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const waiting = await seed("conversation.turn.submit.v1", {
			executionStatus: "waiting",
		});
		const recent = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await prepared(reclaimed);
		await prepared(waiting);
		await prepared(recent);
		await ageConversations(reclaimed.conversationId, waiting.conversationId);
		await failAgentWorkload();
		await reverify();
		await failAgentWorkload();

		// 失败的 Agent 不升级任何 Sandbox。
		await expect(upgrade()).resolves.toBe(0);
		// 与 Magic 对齐：只要 Sandbox 空闲且执行已终态就回收，不要求 Agent 就绪或 policy 当前。
		await expect(upgrade(30 * 60 * 1000)).resolves.toBe(1);
		expect(await sandboxState(reclaimed.conversationId)).toMatchObject({
			desired_state: "stopped",
			status: "unavailable",
			resource_fence: 2,
			intent_status: "pending",
			payload: {
				lifecycle: {
					reason: "idle_reclaim",
					resumeRequested: false,
					authority: { workloadRevision: 4, targetDesiredState: "running" },
				},
			},
		});
		for (const kept of [waiting, recent])
			expect(await sandboxState(kept.conversationId)).toMatchObject({
				desired_state: "running",
				status: "ready",
				intent_status: "succeeded",
			});
		expect(
			await client`select details->>'reason' as reason from platform.audit_events where action = 'conversation.sandbox.idle_reclaim_requested'`,
		).toEqual([{ reason: "idle_reclaim" }]);
	});

	it("reclaims an idle stale Sandbox instead of upgrading it, and still upgrades a recent one (#2239)", async () => {
		const idle = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		const recent = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await prepared(idle);
		await prepared(recent);
		await ageConversations(idle.conversationId);
		await reverify();

		await expect(upgrade(30 * 60 * 1000)).resolves.toBe(2);
		expect(await sandboxState(idle.conversationId)).toMatchObject({
			desired_state: "stopped",
			payload: {
				lifecycle: { reason: "idle_reclaim", resumeRequested: false },
			},
		});
		expect(await sandboxState(recent.conversationId)).toMatchObject({
			desired_state: "stopped",
			payload: { lifecycle: { reason: "upgrade" } },
		});
	});

	it("reclaims idle Sandboxes from a failed Workload's periodic write-back (#2239)", async () => {
		await seedCapacityAgent("agent-dispatch", 8, "custom");
		const [seeded] =
			await client`select state->'verified'->'configuration' as configuration from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		await client`insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
			values ('agent-dispatch', 4, 'reclaim-test-source', now(), ${client.json(seeded?.configuration)})`;
		const idle = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await prepared(idle);
		await ageConversations(idle.conversationId);
		// 与 agent_afe16fe8 的现场一致：Workload 已滚动，Sandbox policy 过期。
		await reverify();
		await failAgentWorkload();
		// 现场中失败 Agent 的服务可用性已投影为 unavailable。
		await client`update platform.agent_applications set service_availability = 'unavailable', failure_code = 'health_check_failed' where agent_id = 'agent-dispatch'`;
		const workload = openPostgresWorkloadReconciliationStoreV1({
			databaseUrl,
			retryDelayMs: 0,
			monitorDelayMs: 0,
		});
		try {
			await client`update platform.workload_reconciliations set next_attempt_at = now() where agent_id = 'agent-dispatch'`;
			// 已失败 Workload 的周期写回不改变状态，同一事务回收空闲 Sandbox。
			await expect(
				workload.runNext("workload-worker", async (input) => {
					expect(input.state?.phase).toBe("failed");
					return input.state!;
				}),
			).resolves.toBe("advanced");
			const [failed] =
				await client`select state->>'phase' as phase from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
			expect(failed?.phase).toBe("failed");
			expect(await sandboxState(idle.conversationId)).toMatchObject({
				desired_state: "stopped",
				status: "unavailable",
				intent_status: "pending",
				payload: { lifecycle: { reason: "idle_reclaim" } },
			});
		} finally {
			await workload.close();
		}
	});

	it("upgrades from the periodic ready Workload write-back, never from a discarded step", async () => {
		await seedCapacityAgent("agent-dispatch", 8, "custom");
		const [seeded] =
			await client`select state->'verified'->'configuration' as configuration from platform.workload_reconciliations where agent_id = 'agent-dispatch'`;
		await client`insert into platform.agent_configuration_revisions
			(agent_id, revision, source_reference, created_at, configuration)
			values ('agent-dispatch', 4, 'upgrade-test-source', now(), ${client.json(seeded?.configuration)})`;
		const idle = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await prepared(idle);
		await reverify();
		const before = await sandboxState(idle.conversationId);
		const workload = openPostgresWorkloadReconciliationStoreV1({
			databaseUrl,
			retryDelayMs: 0,
			monitorDelayMs: 0,
		});
		try {
			// A writer commits during the step: the result is discarded unwritten.
			await expect(
				workload.runNext("workload-worker", async (input) => {
					await client`update platform.agent_applications set management_revision = 2 where agent_id = 'agent-dispatch'`;
					return input.state!;
				}),
			).resolves.toBe("advanced");
			expect(await sandboxState(idle.conversationId)).toEqual(before);
			await client`update platform.workload_reconciliations set next_attempt_at = now() where agent_id = 'agent-dispatch'`;
			// The monitor step keeps the ready state; its write-back upgrades.
			await expect(
				workload.runNext("workload-worker", async (input) => input.state!),
			).resolves.toBe("advanced");
			expect(await sandboxState(idle.conversationId)).toMatchObject({
				desired_state: "stopped",
				status: "unavailable",
				intent_status: "pending",
				payload: {
					lifecycle: {
						reason: "upgrade",
						authority: { managementRevision: 2 },
					},
				},
			});
		} finally {
			await workload.close();
		}
	});

	it("rolls back every upgrade write with the failed write-back transaction", async () => {
		const idle = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
		});
		await prepared(idle);
		await reverify();
		const before = await sandboxState(idle.conversationId);
		await expect(
			client.begin(async (transaction) => {
				await transaction`select id from platform.agents where id = 'agent-dispatch' for update`;
				await persistSessionSandboxUpgradeIntents(transaction, {
					agentId: "agent-dispatch",
					workerId: "workload-worker",
					traceId: "upgrade-trace",
					requestId: "upgrade-request",
				});
				throw new Error("controlled write-back failure");
			}),
		).rejects.toThrow("controlled write-back failure");
		expect(await sandboxState(idle.conversationId)).toEqual(before);
		expect(
			await client`select 1 from platform.audit_events where action = 'conversation.sandbox.upgrade_requested'`,
		).toHaveLength(0);
	});

	it("drains and re-prepares the same Sandbox and PVC under the new deployment while the waiting Turn keeps its place", async () => {
		const work = await seed();
		await client`insert into platform.agent_owners (agent_id,owner_id,created_at) values ('agent-dispatch','owner-a',now()),('agent-dispatch','actor-dispatch',now())`;
		const sandbox = await prepared(work);
		await reverify();
		const turn = await claim(work.itemId);
		const query = new PostgresConversationQueryV1({ databaseUrl });
		let store = sandboxStore();
		try {
			if (turn.decision.outcome !== "claimed")
				throw new Error("Expected claim");
			await expect(
				turn.store.prepareRuntimeDispatch({
					claim: turn.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe("sandbox_wait");
			await expect(upgrade()).resolves.toBe(1);
			// Not ready because of the upgrade: the Session's own wait, no occupancy.
			const waiting = await dispatchState(work);
			await expect(
				turn.store.prepareRuntimeDispatch({
					claim: turn.decision.claim,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe("sandbox_wait");
			expect(await dispatchState(work)).toEqual(waiting);
			expect(waiting).toMatchObject({ execution_status: "submitted" });
			await expect(
				client.begin((transaction) =>
					readSessionSandboxUpgrading(transaction, work.conversationId),
				),
			).resolves.toBe(true);
			await expect(
				query.get(
					{ actorId: "actor-dispatch", channelId: "web" },
					work.conversationId,
				),
			).resolves.toMatchObject({
				conversation: { sandboxReady: false, sandboxUpdating: true },
			});

			const request = {
				schemaVersion: 1 as const,
				itemId: sandbox.itemId,
				workerId: "sandbox-worker",
				leaseDurationMs: 30_000,
			};
			const claimed = await store.claimSandboxReconciliation(request);
			if (!claimed?.lifecycle) throw new Error("Expected drain claim");
			let drain: SessionSandboxReconciliationClaimV1 = claimed;
			expect(drain).toMatchObject({
				purpose: "drain",
				desiredState: "stopped",
				resourceFence: 2,
				drainComputeAllowed: true,
				lifecycle: { reason: "upgrade", stopReceipt: null },
			});
			const resources = sandbox.resources;
			for (const resource of resources.filter(
				(resource) => resource.kind !== "PersistentVolumeClaim",
			)) {
				const intent = {
					schemaVersion: 1 as const,
					state: "delete-requested" as const,
					deleteAttemptId: `upgrade-delete-${resource.kind}`,
					deleteAttempted: false,
					deleteCallResult: "not-attempted" as const,
					sourceGeneration: 1,
					resourceFence: 1,
					managementFence: drain.lifecycle!.authority.managementFence,
					resource,
					preconditions: {
						uid: resource.uid,
						resourceVersion: resource.resourceVersion,
					},
				};
				for (const progress of [
					intent,
					{
						...intent,
						state: "absent" as const,
						deleteAttempted: resource.kind !== "NetworkPolicy",
						deleteCallResult:
							resource.kind === "NetworkPolicy"
								? ("not-attempted" as const)
								: ("acknowledged" as const),
						absence: {
							kind: resource.kind,
							namespace: resource.namespace,
							name: resource.name,
						},
					},
				]) {
					const result = await store.recordSandboxDeletionProgress({
						claim: drain,
						progress,
						leaseDurationMs: 30_000,
					});
					if (result.status !== "committed")
						throw new Error(`Expected ${resource.kind} progress`);
					drain = result.claim;
				}
			}
			const pvc = resources.find(
				(resource) => resource.kind === "PersistentVolumeClaim",
			)!;
			const receipt = {
				schemaVersion: 1 as const,
				sandboxId: drain.sandbox.sandboxId,
				sessionId: drain.sandbox.sessionId,
				sourceGeneration: 1,
				sourceResourceFence: 1,
				targetGeneration: 1,
				targetResourceFence: 2,
				removed: resources
					.filter((resource) => resource.kind !== "PersistentVolumeClaim")
					.map((resource) => ({
						resource,
						preconditions: {
							uid: resource.uid,
							resourceVersion: resource.resourceVersion,
						},
						absence: {
							kind: resource.kind,
							namespace: resource.namespace,
							name: resource.name,
						},
					})),
				retainedPVC: pvc,
			};
			await expect(
				store.recordSandboxObservation({
					claim: drain,
					observation: {
						status: "stopped",
						resources: [pvc],
						sourceStop: receipt,
					},
				}),
			).resolves.toBe("committed");
			await client`update platform.outbox_items set available_at = now() where id = ${sandbox.itemId}`;
			await store.close();
			// Deployment adopts the ACS default while the original ECI Sandbox is stopped.
			await client`update platform.workload_reconciliations set state =
				jsonb_set(jsonb_set(state, '{verified,executionCapacity,resourceConfigurationHash}',
					to_jsonb(${acsSandboxPolicy.resourceConfigurationHash}::text)),
					'{candidate,executionCapacity,resourceConfigurationHash}',
					to_jsonb(${acsSandboxPolicy.resourceConfigurationHash}::text))
				where agent_id = 'agent-dispatch'`;
			store = sandboxStore({
				...acsSandboxPolicy,
				retainedCapacityCurrent: (hash, verified) =>
					hash === sandboxPolicy.resourceConfigurationHash &&
					verified.resourceConfigurationHash ===
						acsSandboxPolicy.resourceConfigurationHash,
			});
			const replacement = await store.claimSandboxReconciliation(request);
			if (!replacement) throw new Error("Expected replacement preparation");
			expect(replacement).toMatchObject({
				purpose: "prepare",
				desiredState: "running",
				sandbox: drain.sandbox,
				resourceFence: 2,
				policy: { ...sandboxPolicy, workloadRevision: 7 },
				previousObservation: { resources: [pvc] },
				deployment: { workloadRevision: 7 },
				lifecycle: { reason: "upgrade", stopReceipt: receipt },
			});
			await expect(
				store.prepareSandboxReconciliation({
					claim: replacement,
					leaseDurationMs: 30_000,
				}),
			).resolves.toBe(true);
			const rebuilt = resources.map((resource) =>
				resource.kind === "PersistentVolumeClaim"
					? resource
					: {
							...resource,
							uid: `upgraded-${resource.uid}`,
							resourceVersion: "2",
						},
			);
			await expect(
				store.recordSandboxObservation({
					claim: replacement,
					observation: { status: "ready", resources: rebuilt },
				}),
			).resolves.toBe("committed");
			const [allocation] = await client`
				select sandbox_id, status, desired_state, resource_fence::int as resource_fence,
					resource_policy->>'workloadRevision' as workload_revision,
					resource_observation from platform.session_sandbox_allocations
				where conversation_id = ${work.conversationId}`;
			expect(allocation).toMatchObject({
				sandbox_id: sandbox.sandboxId,
				status: "ready",
				desired_state: "running",
				resource_fence: 2,
				workload_revision: "7",
			});
			expect(
				allocation!.resource_observation.resources.find(
					(resource: { kind: string }) =>
						resource.kind === "PersistentVolumeClaim",
				),
			).toEqual(pvc);
			await expect(
				client.begin((transaction) =>
					readSessionSandboxUpgrading(transaction, work.conversationId),
				),
			).resolves.toBe(false);
			await expect(
				query.get(
					{ actorId: "actor-dispatch", channelId: "web" },
					work.conversationId,
				),
			).resolves.toMatchObject({ conversation: { sandboxReady: true } });
			// The same queued Turn now dispatches on the upgraded Sandbox.
			await turn.store.close();
			await client`update platform.outbox_items set status = 'pending', lease_owner = null, lease_expires_at = null, available_at = now() where id = ${work.itemId}`;
			const resumed = await claim(work.itemId, "worker-after-upgrade");
			try {
				if (resumed.decision.outcome !== "claimed")
					throw new Error("Expected the waiting Turn to resume");
				await expect(
					store.prepareRuntimeDispatch({
						claim: resumed.decision.claim,
						leaseDurationMs: 30_000,
					}),
				).resolves.toBe(true);
				expect(await dispatchState(work)).toMatchObject({
					execution_status: "unknown",
				});
			} finally {
				await resumed.store.close();
			}
			await client`update platform.conversation_executions set status = 'completed' where execution_id = ${work.executionId}`;
			// A ready replacement can lose its Pod again while its old receipt is retained.
			const lostAgain = await claimReopened(store, sandbox.itemId);
			expect(lostAgain.lifecycle?.stopReceipt).toEqual(receipt);
			await expect(
				store.recordSandboxObservation({
					claim: lostAgain,
					observation: {
						status: "unknown",
						failureCode: "sandbox.pod_lost",
						resources: rebuilt,
					},
				}),
			).resolves.toBe("committed");
			expect(await sandboxState(work.conversationId)).toMatchObject({
				resource_fence: 3,
				desired_state: "stopped",
				intent_status: "pending",
				payload: {
					lifecycle: {
						reason: "idle_reclaim",
						stopReceipt: null,
						resumeRequested: true,
						source: {
							resourceFence: 2,
							observation: { status: "ready", resources: rebuilt },
						},
					},
				},
			});
		} finally {
			await Promise.allSettled([
				turn.store.close(),
				store.close(),
				query.close(),
			]);
		}
	});
});

describe("aborted dispatch polls (#2664)", () => {
	it("does not strand pooled connections when polled with an already aborted signal", async () => {
		const store = open();
		try {
			const controller = new AbortController();
			controller.abort();
			// 连接池默认 10 个连接；之前每次「先 cancel 再 await」都会让一个连接卡在「已满」。
			for (let attempt = 0; attempt < 12; attempt++)
				expect(
					await store.findDispatchable({ limit: 1, signal: controller.signal }),
				).toEqual([]);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const result = await Promise.race([
				store.findDispatchable({ limit: 1 }).then(() => "resolved"),
				new Promise<string>((resolve) => {
					timer = setTimeout(() => resolve("hung"), 5_000);
				}),
			]);
			clearTimeout(timer);
			expect(result).toBe("resolved");
		} finally {
			await store.close();
		}
	});
});

/** Web 排队消息：与写入路径相同的等待 Execution、来源消息、只能由认领准入的 Turn 与原任务授权。 */
async function seedQueued(
	work: Awaited<ReturnType<typeof seed>>,
	deadlineMs = 60_000,
) {
	const suffix = fixture++;
	const executionId = `execution-queued-${suffix}`;
	const messageId = `message-queued-${suffix}`;
	const turnId = `turn-queued-${suffix}`;
	await client`
		insert into platform.conversation_executions
			(execution_id, conversation_id, sandbox_id, agent_id, actor_id, principal_type, channel_id, turn_id,
			 status, task_wait_order, task_wait_deadline, session_generation, delivery_fence,
			 authorization_revision, model_configuration_revision, model_option_id, reasoning_level,
			 last_event_sequence, created_at, updated_at)
		select ${executionId}, e.conversation_id, e.sandbox_id, e.agent_id, e.actor_id, e.principal_type,
			e.channel_id, ${turnId}, 'waiting', 100000 + ${suffix},
			clock_timestamp() + (${deadlineMs}::bigint * interval '1 millisecond'), 1, 0,
			'authorization-dispatch', 4, 'model-option-dispatch', 'medium', 0, now(), now()
		from platform.conversation_executions e where e.execution_id = ${work.executionId}
	`;
	await client`
		insert into platform.conversation_messages
			(message_id, conversation_id, actor_id, role, text, execution_id, status, created_at, updated_at)
		values (${messageId}, ${work.conversationId}, 'actor-dispatch', 'user',
			'queued dispatch fixture', ${executionId}, 'submitted', now(), now())
	`;
	await client`
		insert into platform.outbox_items
			(id, scope_type, scope_id, operation, payload, trace_id, request_id,
			 available_at, created_at, updated_at)
		values (${`conversation:turn:${executionId}`}, 'conversation', ${work.conversationId},
			'conversation.turn.submit.v1', ${client.json({
				schemaVersion: 1,
				conversationId: work.conversationId,
				executionId,
				messageId,
				turnId,
				sessionGeneration: 1,
				modelConfigurationRevision: 4,
				modelOptionId: "model-option-dispatch",
				reasoningLevel: "medium",
			})}, 'trace-queued', 'request-queued', 'infinity', now(), now())
	`;
	await client`insert into platform.agent_owners (agent_id, owner_id, created_at)
		values ('agent-dispatch', 'actor-dispatch', now()) on conflict do nothing`;
	await client`insert into platform.task_authorization_records(id, execution_id, boundary)
		values (${`authorization-${executionId}`}, ${executionId}, ${client.json({
			schemaVersion: 1,
			principal: { kind: "user", id: "actor-dispatch" },
			agentId: "agent-dispatch",
			channelId: "web",
			identityRevision: "identity-dispatch",
			agentAuthorizationRevision: "authorization-dispatch",
			// actor-dispatch 是 Owner：出队前重验的当前访问来源是 owner。
			accessSources: [{ kind: "owner", userId: "actor-dispatch" }],
		})})`;
	return {
		conversationId: work.conversationId,
		executionId,
		messageId,
		itemId: `conversation:turn:${executionId}`,
	};
}

async function queuedOutcome(queued: { executionId: string }) {
	const [row] = await client`
		select e.status as execution, m.status as message, m.failure_code
		from platform.conversation_executions e
		join platform.conversation_messages m on m.execution_id = e.execution_id
		where e.execution_id = ${queued.executionId}
	`;
	const events = await client<{ event_payload: unknown }[]>`
		select event_payload from platform.conversation_events
		where execution_id = ${queued.executionId} and event_type = 'task.status'
		order by sequence
	`;
	return { ...row, events: events.map(({ event_payload }) => event_payload) };
}

describe("Web bounded queue dispatch (#3376)", () => {
	const queueStore = () =>
		new PostgresConversationDispatchStoreV1({
			databaseUrl,
			userDirectory: {
				resolveUser: async (userId: string) => ({
					schemaVersion: 1 as const,
					userId,
					accountStatus: "active" as const,
					organizationIds: [],
					authorizationRevision: "identity-dispatch",
				}),
			},
		});
	const claim = async (itemId: string) => {
		const store = queueStore();
		const decision = await store.claim({
			schemaVersion: 1,
			itemId,
			workerId: "queue-worker",
			leaseDurationMs: 30_000,
		});
		return { store, decision };
	};
	it("admits queued messages one at a time in FIFO order after the current reply", async () => {
		const active = await seed("conversation.turn.submit.v1");
		const first = await seedQueued(active);
		const second = await seedQueued(active);
		const stores: PostgresConversationDispatchStoreV1[] = [];
		const attempt = async (itemId: string) => {
			const result = await claim(itemId);
			stores.push(result.store);
			return result.decision;
		};
		try {
			// 当前回复占用会话：排队消息继续等待，不并发启动第二个回复。
			expect(await attempt(first.itemId)).toEqual({ outcome: "busy" });
			await client`update platform.conversation_executions set status = 'completed' where execution_id = ${active.executionId}`;
			// 只准入同会话中等待顺序最小的一条。
			expect(await attempt(second.itemId)).toEqual({ outcome: "busy" });
			const admitted = await attempt(first.itemId);
			expect(admitted).toMatchObject({
				outcome: "claimed",
				claim: {
					executionId: first.executionId,
					executionStatus: "waiting",
				},
			});
			expect(await queuedOutcome(second)).toMatchObject({
				execution: "waiting",
				message: "submitted",
			});
		} finally {
			await Promise.all(stores.map((store) => store.close()));
		}
	});

	it("keeps the queue when the current reply is being stopped", async () => {
		const active = await seed("conversation.turn.submit.v1", {
			executionStatus: "processing",
			hostSessionRef: "host-queue-stop",
		});
		await seedStop(active);
		const queued = await seedQueued(active);
		const { store, decision } = await claim(queued.itemId);
		try {
			// 停止只作用于当前回复：确认停止前排队消息等待，不被清空。
			expect(decision).toEqual({ outcome: "busy" });
			expect(await queuedOutcome(queued)).toMatchObject({
				execution: "waiting",
				message: "submitted",
			});
		} finally {
			await store.close();
		}
	});

	it("ends an expired queued message with TASK_WAIT_TIMEOUT and a status event", async () => {
		const active = await seed("conversation.turn.submit.v1");
		const queued = await seedQueued(active, 1);
		await client`update platform.conversation_executions
			set created_at = clock_timestamp() - interval '2 seconds',
				task_wait_deadline = clock_timestamp() - interval '1 second'
			where execution_id = ${queued.executionId}`;
		const { store, decision } = await claim(queued.itemId);
		try {
			expect(decision).toEqual({ outcome: "failed" });
			expect(await queuedOutcome(queued)).toEqual({
				execution: "failed",
				message: "failed",
				failure_code: "TASK_WAIT_TIMEOUT",
				events: [
					{
						type: "task.status",
						status: "failed",
						reason: "TASK_WAIT_TIMEOUT",
					},
				],
			});
			expect(await dispatchState(queued)).toMatchObject({ status: "failed" });
		} finally {
			await store.close();
		}
	});

	it("cancels a queued message whose sender lost access before it starts", async () => {
		const active = await seed("conversation.turn.submit.v1");
		const queued = await seedQueued(active);
		const sibling = await seed("conversation.turn.submit.v1");
		const unaffected = await seedQueued(sibling);
		await client`insert into platform.platform_user_disables (user_id) values ('actor-dispatch') on conflict do nothing`;
		const { store, decision } = await claim(queued.itemId);
		try {
			expect(decision).toEqual({ outcome: "failed" });
			// 出队前重验发现权限失效：取消且不投递，取消事件带受限原因。
			expect(await queuedOutcome(queued)).toEqual({
				execution: "cancelled",
				message: "failed",
				failure_code: "AUTHORIZATION_REVOKED",
				events: [
					{
						type: "task.status",
						status: "cancelled",
						reason: "AUTHORIZATION_REVOKED",
					},
				],
			});
			// 只作用于被认领的这一条；其他会话的排队消息由各自的认领重验。
			expect(await queuedOutcome(unaffected)).toMatchObject({
				execution: "waiting",
			});
		} finally {
			await store.close();
			await client`delete from platform.platform_user_disables where user_id = 'actor-dispatch'`;
		}
	});

	it("fails the conversation's waiting queue when generation isolation makes it unavailable", async () => {
		const work = await seedIsolation();
		const queued = await seedQueued(work);
		const store = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		const useCase = createConversationDispatchUseCaseV1(
			{
				store,
				authorization: isolationAuthorization,
				runtimeHost: isolationHost(work),
				events,
			},
			{ retryDelayMs: 0 },
		);
		try {
			for (
				let attempt = 0;
				attempt < 6 &&
				(await isolationState(work))?.isolation_status !== "confirmed";
				attempt++
			)
				await useCase.dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "worker-queue-isolation",
				});
			expect(await isolationState(work)).toMatchObject({
				status: "unavailable",
				isolation_status: "confirmed",
			});
			expect(await queuedOutcome(queued)).toEqual({
				execution: "failed",
				message: "failed",
				failure_code: "CONVERSATION_UNAVAILABLE",
				events: [
					{
						type: "task.status",
						status: "failed",
						reason: "CONVERSATION_UNAVAILABLE",
					},
				],
			});
			expect(await dispatchState(queued)).toMatchObject({ status: "failed" });
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});
});

describe("Files4266 terminal event recovery diagnosis", () => {
	it.each(["processing", "unknown", "completed"] as const)(
		"Files4266 discovers original %s Turn recovery after Sandbox stop",
		async (status) => {
			const work = await seed("conversation.turn.submit.v1", {
				executionStatus: status,
				executionFence: 3,
				hostSessionRef: "original-host",
			});
			await client`update platform.conversation_executions
        set last_runtime_cursor='cursor-21', last_event_sequence=21
        where execution_id=${work.executionId}`;
			await client`update platform.outbox_items
        set status='retry_scheduled', attempt_count=3, delivery_fence=3,
            available_at=clock_timestamp()-interval '1 second',
            lease_owner=null,lease_expires_at=null where id=${work.itemId}`;
			await client`update platform.session_sandbox_allocations
        set status='stopped',desired_state='stopped' where conversation_id=${work.conversationId}`;
			const store = open();
			try {
				const found = await store.findDispatchable({ limit: 256 });
				expect(found.some((x) => x.itemId === work.itemId)).toBe(true);
			} finally {
				await store.close();
			}
		},
	);
	it("Files4266 claims terminal original event recovery without a running Sandbox", async () => {
		const work = await seed("conversation.turn.submit.v1", {
			executionStatus: "completed",
			executionFence: 3,
			hostSessionRef: "original-host",
		});
		await client`update platform.conversation_executions
      set last_runtime_cursor='cursor-21',last_event_sequence=21 where execution_id=${work.executionId}`;
		await client`update platform.outbox_items set status='retry_scheduled',
      attempt_count=3,delivery_fence=3,available_at=clock_timestamp()-interval '1 second'
      where id=${work.itemId}`;
		await client`update platform.session_sandbox_allocations
      set status='stopped',desired_state='stopped' where conversation_id=${work.conversationId}`;
		const store = open();
		try {
			const result = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "files4266",
				leaseDurationMs: 30000,
			});
			expect(result.outcome).toBe("claimed");
		} finally {
			await store.close();
		}
	});
});

describe("terminal original Turn control authority (#4266)", () => {
	async function terminalWork() {
		const work = await acceptedKeyWork("web");
		const first = await claim(work.itemId);
		try {
			if (first.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			const original = first.decision.claim;
			expect(
				await first.store.prepareRuntimeDispatch({
					claim: original,
					leaseDurationMs: 30_000,
				}),
			).toBe(true);
			expect(
				await first.store.recordRuntimeResponse({
					claim: original,
					hostSessionRef: "original-host",
					originalOperationAccepted: true,
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
				}),
			).toBe(true);
			expect(
				await first.store.retry({
					claim: original,
					retryDelayMs: 0,
					errorCode: "RUNTIME_STREAM_INCOMPLETE",
					transition: {},
				}),
			).toBe(true);
		} finally {
			await first.store.close();
		}
		await client`update platform.session_sandbox_allocations set status='stopped',desired_state='stopped' where conversation_id=${work.conversationId}`;
		await client`update platform.agent_applications set status='stopped',desired_state='stopped',service_availability=null where agent_id='agent-dispatch'`;
		return work;
	}
	it.each([false, true])(
		"requires an explicit same-principal intent and original proof before reopening a failed archive (restart=%s)",
		async (restartAfterDurableAck) => {
			const work = await terminalWork();
			await client`insert into platform.agent_owners (agent_id,owner_id,created_at)
			values ('agent-dispatch','owner-a',clock_timestamp()) on conflict do nothing`;
			await client`insert into platform.agent_availability (agent_id,target_type,target_id)
			values ('agent-dispatch','user','actor-dispatch') on conflict do nothing`;
			await client`delete from platform.audit_events where target_id=${work.executionId} and action='conversation.runtime.terminal.observed'`;
			await client`update platform.session_sandbox_allocations set status='ready', desired_state='running'
			where conversation_id=${work.conversationId}`;
			const [target] = await client`
			select resource_fence::int as fence,
				(select r->>'uid' from jsonb_array_elements(resource_observation->'resources') r where r->>'kind'='Pod') as pod,
				(select r->>'uid' from jsonb_array_elements(resource_observation->'resources') r where r->>'kind'='PersistentVolumeClaim') as pvc
			from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`;
			const archiveTarget = {
				podUid: target?.pod,
				pvcUid: target?.pvc ?? null,
				resourceFence: target?.fence,
				sourceResourceFence: target?.fence,
			};
			const executionTransaction =
				new PostgresConversationExecutionTransactionV1({ databaseUrl });
			const suspendedWriter = new PostgresConversationExecutionTransactionV1({
				databaseUrl,
				archiveRecoveryWriteEnabled: false,
			});
			let directoryActive = true;
			let pauseArchiveDirectory: ((read: number) => Promise<void>) | undefined;
			let archiveReads = 0;
			const waitPast = async (deadline: number) => {
				await client`select pg_sleep(greatest(0, (${deadline + 25}::float8 / 1000) - extract(epoch from clock_timestamp())::float8))`;
			};
			const taskUser = (userId: string, active: boolean) => ({
				schemaVersion: 1 as const,
				userId,
				accountStatus: active ? ("active" as const) : ("disabled" as const),
				organizationIds: [],
				authorizationRevision: "identity-dispatch",
			});
			const archiveUserDirectory = {
				async resolveUser(userId: string) {
					if (pauseArchiveDirectory)
						await pauseArchiveDirectory(++archiveReads);
					return taskUser(userId, directoryActive);
				},
			};
			const eventsTransaction = new PostgresConversationEventTransactionV1({
				databaseUrl,
				archiveUserDirectory,
			});
			const store = new PostgresConversationDispatchStoreV1({
				databaseUrl,
				userDirectory: {
					resolveUser: async (userId) => taskUser(userId, true),
				},
				archiveUserDirectory,
				archiveReadinessVersion: 2,
			});
			const legacyWorker = new PostgresConversationDispatchStoreV1({
				databaseUrl,
			});
			const workerWithoutFreshDirectory =
				new PostgresConversationDispatchStoreV1({
					databaseUrl,
					archiveReadinessVersion: 2,
					userDirectory: {
						resolveUser: async (userId) => taskUser(userId, true),
					},
				});
			const legacyCannotClaim = async () => {
				const readLeases = () => client`
					select id, status, attempt_count, delivery_fence, lease_owner, lease_expires_at
					from platform.outbox_items where id=${work.itemId}
						or (scope_id=${work.itemId} and operation='conversation.archive.recovery.v1')
					order by id
				`;
				const before = await readLeases();
				for (const worker of [legacyWorker, workerWithoutFreshDirectory]) {
					expect(
						await worker.findDispatchable({ limit: 256 }),
					).not.toContainEqual(
						expect.objectContaining({ itemId: work.itemId }),
					);
					expect(
						(
							await worker.claim({
								schemaVersion: 1,
								itemId: work.itemId,
								workerId: "ineligible-worker",
								leaseDurationMs: 30_000,
							})
						).outcome,
					).not.toBe("claimed");
				}
				expect(await readLeases()).toEqual(before);
			};
			const readAuthority = {
				schemaVersion: 1 as const,
				actorId: "actor-dispatch",
				agentId: "agent-dispatch",
				channelId: "web",
				authorizationRevision: "authorization-dispatch",
				supportsSupplementaryInstruction: false,
				taskBoundary: {
					schemaVersion: 1 as const,
					principal: { kind: "user" as const, id: "actor-dispatch" },
					agentId: "agent-dispatch",
					channelId: "web",
					identityRevision: "identity-dispatch",
					agentAuthorizationRevision: "authorization-dispatch",
					accessSources: [{ kind: "user" as const, userId: "actor-dispatch" }],
				},
			};
			let proof = false;
			let revokeWhileProving = false;
			let revokeDuringEvent = false;
			let advanceFenceDuringEvent = false;
			let submissions = 0;
			const acknowledgements: string[] = [];
			const runtimeHost = isolationHost(work, {
				async recoverOriginalStatus(_request, _signal, onTarget) {
					if (proof) onTarget?.(archiveTarget);
					if (revokeWhileProving) directoryActive = false;
					return proof
						? {
								schemaVersion: 2,
								outcome: "found",
								status: "completed",
								executionId: work.executionId,
								hostSessionRef: "original-host",
							}
						: {
								schemaVersion: 2,
								outcome: "not_found",
								executionId: work.executionId,
								hostSessionRef: "original-host",
							};
				},
				async dispatch() {
					submissions++;
					throw new Error("Unexpected business dispatch");
				},
				async *events(_request, _signal, hooks) {
					hooks?.archiveTarget?.(archiveTarget);
					if (advanceFenceDuringEvent)
						await client`update platform.session_sandbox_allocations set resource_fence=resource_fence+1
						where conversation_id=${work.conversationId}`;
					if (revokeDuringEvent) {
						directoryActive = false;
						if (restartAfterDurableAck) {
							yield {
								schemaVersion: 1,
								type: "text",
								executionId: work.executionId,
								adapterEventKey: "explicit-recovery-revoked-text",
								cursor: "explicit-recovery-revoked-text-cursor",
								occurredAt: "2026-11-20T10:06:21.000Z",
								payload: { delta: "revoked text" },
							};
							hooks?.archiveTarget?.(archiveTarget);
						}
					}
					yield {
						schemaVersion: 1,
						type: "completed",
						executionId: work.executionId,
						adapterEventKey: "explicit-recovery-terminal",
						cursor: "explicit-recovery-cursor",
						occurredAt: "2026-11-20T10:06:21.000Z",
						payload: { status: "completed" },
					};
				},
				async acknowledge(request, _signal, onTarget) {
					onTarget?.(archiveTarget);
					acknowledgements.push(request.confirmedCursor);
				},
			});
			const events = createConversationEventUseCaseV1({
				transaction: eventsTransaction,
			});
			const dispatch = createConversationDispatchUseCaseV1(
				{
					store,
					runtimeHost,
					authorization: {
						async authorize(input) {
							const authorization =
								await isolationAuthorization.authorize(input);
							return authorization.outcome === "allowed"
								? {
										outcome: "allowed",
										authority: {
											...authorization.authority,
											controlOnly: true,
										},
									}
								: authorization;
						},
					},
					events,
				},
				{ recoveryBudgetMs: 10_000, retryDelayMs: 0 },
			);
			const run = (workerId: string) =>
				dispatch.dispatch({ schemaVersion: 1, itemId: work.itemId, workerId });
			const observe =
				() => client`select details from platform.audit_events where target_id=${work.executionId}
			and action='conversation.archive.observed' order by id`;
			try {
				const claimed = await store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "old-round",
					leaseDurationMs: 30_000,
				});
				if (claimed.outcome !== "claimed")
					throw new Error("Expected original lease");
				const checkpoint = () =>
					store.archiveOriginalTurn({
						claim: claimed.claim,
						budgetMs: 50,
						targetUnavailable: true,
					});
				const initial = await checkpoint();
				if (initial?.status !== "unavailable") {
					await client`select pg_sleep(0.075)`;
					expect(await checkpoint()).toMatchObject({ status: "unavailable" });
				}
				const history = await observe();
				const failed = history.at(-1)?.details.archive;
				expect(
					(await store.findDispatchable({ limit: 10 })).some(
						(item) => item.itemId === work.itemId,
					),
				).toBe(false);
				expect((await run("unrequested-restart")).outcome).toBe("rejected");
				const request = {
					schemaVersion: 1 as const,
					conversationId: work.conversationId,
					executionId: work.executionId,
					purpose: {
						schemaVersion: 1 as const,
						kind: "original-turn-archive" as const,
						failureRef: failed.ref,
						failureRevision: failed.revision,
						idempotencyKey: "recovery-key-001",
					},
				};
				const stage = (query = request, authority = readAuthority) =>
					executionTransaction.requestArchiveRecovery(
						{ query, authority },
						async () => authority,
					);
				expect(
					await suspendedWriter.requestArchiveRecovery(
						{ query: request, authority: readAuthority },
						async () => readAuthority,
					),
				).toEqual({ outcome: "not_applicable" });
				expect(await observe()).toEqual(history);
				expect(
					await stage({ ...request, executionId: "wrong-execution" }),
				).toEqual({ outcome: "denied" });
				expect(
					await stage(request, {
						...readAuthority,
						actorId: "another-user",
						taskBoundary: {
							...readAuthority.taskBoundary,
							principal: { kind: "user", id: "another-user" },
							accessSources: [{ kind: "user", userId: "another-user" }],
						},
					}),
				).toEqual({ outcome: "denied" });
				expect(
					await stage({
						...request,
						purpose: {
							...request.purpose,
							failureRevision: failed.revision + 1,
						},
					}),
				).toEqual({ outcome: "conflict" });
				async function stageAfterDirectoryChange(
					query: typeof request,
					change: "revoked" | "unavailable",
					waitAt: "conversation" | "audit" = "conversation",
				) {
					let current: "active" | typeof change = "active";
					const reads: string[] = [];
					const readAuthorization = createConversationExecutionUseCaseV1({
						transaction: executionTransaction,
						authorization: {
							async authorize(auth) {
								expect(auth).toEqual({
									schemaVersion: 1,
									operation: "conversation.read",
									conversationId: work.conversationId,
								});
								reads.push(current);
								if (current === "unavailable")
									throw new Error("Directory unavailable");
								return current === "active"
									? { outcome: "allowed", authority: readAuthority }
									: { outcome: "denied" };
							},
						},
					});
					const observeIntent = () => client`
						select id, 'outbox' as source from platform.outbox_items
						where scope_id=${work.itemId} and operation='conversation.archive.recovery.v1'
						union all select id, 'audit' as source from platform.audit_events
						where target_id=${work.executionId} and action='conversation.archive.recovery.v1'
						order by source,id`;
					const priorIntents = await observeIntent();
					let pending:
						| ReturnType<typeof readAuthorization.requestMetadataRecovery>
						| undefined;
					await client.begin(async (blocker) => {
						const [owner] = await blocker`select pg_backend_pid() as pid`;
						if (waitAt === "audit")
							await blocker`lock table platform.audit_events in share mode`;
						else
							await blocker`select id from platform.conversations where id=${work.conversationId} for update`;
						pending = readAuthorization.requestMetadataRecovery(query);
						void pending.catch(() => undefined);
						await expect
							.poll(
								async () =>
									(
										await client`select 1 from pg_stat_activity
								where ${owner?.pid} = any(pg_blocking_pids(pid))
								and query like ${waitAt === "audit" ? "%insert into platform.audit_events%" : "%from platform.conversations%for update%"}`
									).length,
								{ timeout: 2000, interval: 10 },
							)
							.toBeGreaterThan(0);
						expect(reads).toEqual(
							waitAt === "audit" ? ["active", "active"] : ["active"],
						);
						current = change;
					});
					if (change === "unavailable")
						await expect(pending).rejects.toMatchObject({
							code: "unavailable",
						});
					else await expect(pending).resolves.toEqual({ outcome: "denied" });
					expect(reads).toEqual(
						waitAt === "audit"
							? ["active", "active", change]
							: ["active", change],
					);
					expect(await observeIntent()).toEqual(priorIntents);
				}
				await stageAfterDirectoryChange(request, "revoked");
				await stageAfterDirectoryChange(request, "unavailable");
				await stageAfterDirectoryChange(request, "revoked", "audit");
				await stageAfterDirectoryChange(request, "unavailable", "audit");
				expect((await stage()).outcome).toBe("scheduled");
				await stageAfterDirectoryChange(request, "revoked");
				await stageAfterDirectoryChange(request, "unavailable");
				expect(await store.findDispatchable({ limit: 10 })).toContainEqual(
					expect.objectContaining({ itemId: work.itemId }),
				);
				expect((await run("missing-proof")).outcome).toBe("rejected");
				expect(await observe()).toEqual(history);
				expect((await dispatchState(work))?.status).toBe("failed");

				proof = true;
				const newRequest = (idempotencyKey: string) => ({
					...request,
					purpose: { ...request.purpose, idempotencyKey },
				});
				expect((await stage(newRequest("revoked-during-proof"))).outcome).toBe(
					"scheduled",
				);
				revokeWhileProving = true;
				expect((await run("revoked-after-proof")).outcome).toBe("rejected");
				expect(await observe()).toEqual(history);
				expect((await dispatchState(work))?.status).toBe("failed");
				revokeWhileProving = false;
				directoryActive = true;

				const invalid = await stage(newRequest("original-host-drift"));
				expect(invalid.outcome).toBe("scheduled");
				await client`update platform.conversations set host_session_ref='replacement-host'
				where id=${work.conversationId}`;
				expect((await run("stale-original")).outcome).toBe("rejected");
				const [invalidIntent] =
					await client`select status from platform.outbox_items where id=${invalid.recoveryRef ?? ""}`;
				expect(invalidIntent?.status).toBe("failed");
				expect(await observe()).toEqual(history);
				await client`update platform.conversations set host_session_ref='original-host'
				where id=${work.conversationId}`;
				const second = {
					...request,
					purpose: { ...request.purpose, idempotencyKey: "recovery-key-002" },
				};
				const scheduled = await Promise.all([stage(second), stage(second)]);
				expect(scheduled.map((decision) => decision.outcome).sort()).toEqual([
					"coalesced",
					"scheduled",
				]);
				expect(scheduled[0]?.recoveryRef).toBe(scheduled[1]?.recoveryRef);
				expect(
					await suspendedWriter.requestArchiveRecovery(
						{ query: second, authority: readAuthority },
						async () => readAuthority,
					),
				).toEqual({
					outcome: "coalesced",
					recoveryRef: scheduled[0]?.recoveryRef,
				});
				expect((await dispatchState(work))?.status).toBe("failed");
				await legacyCannotClaim();
				const lease = await store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "before-restart",
					leaseDurationMs: 30_000,
				});
				if (lease.outcome !== "claimed")
					throw new Error("Expected the explicit proof lease");
				expect(
					await store.claim({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "competing-worker",
						leaseDurationMs: 30_000,
					}),
				).toMatchObject({ outcome: "failed" });
				await client`create function platform.block_recovery_audit() returns trigger language plpgsql as $$
				begin if NEW.action='conversation.archive.observed' then raise exception 'synthetic recovery audit failure'; end if; return NEW; end $$`;
				await client`create trigger block_recovery_audit before insert on platform.audit_events
				for each row execute function platform.block_recovery_audit()`;
				try {
					await expect(
						store.settleArchiveRecoveryProof({
							claim: lease.claim,
							proof: archiveTarget,
							budgetMs: 10_000,
						}),
					).rejects.toThrow();
					expect(await observe()).toEqual(history);
					expect((await dispatchState(work))?.status).toBe("failed");
				} finally {
					await client`drop trigger block_recovery_audit on platform.audit_events`;
					await client`drop function platform.block_recovery_audit()`;
				}
				// The final outbox UPDATE waits even though its row was already
				// locked. Revocation after that wait starts rolls back both writes.
				let waitingReopen: Promise<boolean> | undefined;
				await client.begin(async (blocker) => {
					const [owner] = await blocker`select pg_backend_pid() as pid`;
					await blocker`lock table platform.outbox_items in share mode`;
					waitingReopen = store.settleArchiveRecoveryProof({
						claim: lease.claim,
						proof: archiveTarget,
						budgetMs: 10_000,
					});
					void waitingReopen.catch(() => undefined);
					await expect
						.poll(
							async () =>
								(
									await client`select 1 from pg_stat_activity
									where ${owner?.pid} = any(pg_blocking_pids(pid))
									and query like '%update platform.outbox_items set status=''pending''%'`
								).length,
							{ timeout: 2000, interval: 10 },
						)
						.toBeGreaterThan(0);
					directoryActive = false;
				});
				await expect(waitingReopen).resolves.toBe(false);
				expect(await observe()).toEqual(history);
				expect((await dispatchState(work))?.status).toBe("failed");
				directoryActive = true;
				for (const boundary of ["round", "intent-lease"] as const) {
					const [leaseWindow] = await client<{ end_ms: number }[]>`
						update platform.outbox_items set lease_expires_at=clock_timestamp()+interval '2 seconds'
						where id=${scheduled[0]?.recoveryRef ?? ""}
						returning floor(extract(epoch from lease_expires_at)*1000)::float8 as end_ms
					`;
					if (!leaseWindow) throw new Error("Missing preflight lease");
					archiveReads = 0;
					pauseArchiveDirectory = async (read) => {
						if (read !== 2) return;
						if (boundary === "intent-lease") await waitPast(leaseWindow.end_ms);
						else await client`select pg_sleep(0.4)`;
					};
					try {
						expect(
							await store.settleArchiveRecoveryProof({
								claim: lease.claim,
								proof: archiveTarget,
								budgetMs: boundary === "round" ? 300 : 10_000,
							}),
						).toBe(false);
						expect(archiveReads).toBe(2);
						expect(await observe()).toEqual(history);
						expect((await dispatchState(work))?.status).toBe("failed");
					} finally {
						pauseArchiveDirectory = undefined;
					}
				}
				await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second'
				where id=${scheduled[0]?.recoveryRef ?? ""}`;
				expect((await run("verify-original")).outcome).toBe("retry");
				expect(
					await store.settleArchiveRecoveryProof({
						claim: lease.claim,
						proof: archiveTarget,
						budgetMs: 10_000,
					}),
				).toBe(false);
				const opened = (await observe()).at(-1)?.details.archive;
				expect(opened).toMatchObject({
					ref: scheduled[0]?.recoveryRef,
					status: "pending",
				});
				const intentId = scheduled[0]?.recoveryRef;
				if (!intentId) throw new Error("Missing persisted archive intent");
				const observedLease = async () =>
					(
						await client`
					select status, attempt_count, delivery_fence, lease_owner, lease_expires_at
					from platform.outbox_items where id=${work.itemId}
				`
					)[0];
				const untouched = await observedLease();
				const assertStaleRound = async () => {
					expect(
						await store.claim({
							schemaVersion: 1,
							itemId: work.itemId,
							workerId: "invalid-round",
							leaseDurationMs: 30_000,
						}),
					).toEqual({ outcome: "stale" });
					expect(await observedLease()).toEqual(untouched);
				};
				const missingIntentId = `conversation.archive.recovery:${"f".repeat(64)}`;
				await client`update platform.outbox_items
					set payload=jsonb_set(payload, '{archiveRecoveryIntentId}', to_jsonb(${missingIntentId}::text))
					where id=${work.itemId}`;
				await assertStaleRound();
				// All copied intent fields match, but it is not the active round.
				await client`insert into platform.outbox_items (id,scope_type,scope_id,operation,payload,status,trace_id,request_id)
					select ${missingIntentId},scope_type,scope_id,operation,payload,status,trace_id,request_id
					from platform.outbox_items where id=${intentId}`;
				await assertStaleRound();
				await client`update platform.outbox_items
					set payload=jsonb_set(payload, '{archiveRecoveryIntentId}', to_jsonb(${intentId}::text))
					where id=${work.itemId}`;
				await client`update platform.outbox_items
					set payload=jsonb_set(payload, '{readinessVersion}', '3'::jsonb) where id=${intentId}`;
				await assertStaleRound();
				await client`update platform.outbox_items
					set payload=jsonb_set(payload, '{readinessVersion}', '2'::jsonb) where id=${intentId}`;
				await legacyCannotClaim();
				expect((await stage(second)).outcome).toBe("coalesced");
				expect((await observe()).at(-1)?.details.archive.deadlineAtMs).toBe(
					opened.deadlineAtMs,
				);
				revokeDuringEvent = true;
				expect((await run("revoked-during-event")).outcome).toBe("stale");
				expect(directoryActive).toBe(false);
				expect(acknowledgements).toEqual([]);
				expect(
					await client`select 1 from platform.conversation_events where execution_id=${work.executionId}`,
				).toHaveLength(0);
				expect(
					(await observe()).at(-1)?.details.archive.acknowledgedCursor,
				).toBeNull();
				revokeDuringEvent = false;
				directoryActive = true;
				await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second'
				where id=${work.itemId} and status='processing'`;
				await legacyCannotClaim();
				advanceFenceDuringEvent = true;
				expect((await run("stale-resource-fence")).outcome).toBe("stale");
				expect(acknowledgements).toEqual([]);
				expect(
					await client`select 1 from platform.conversation_events where execution_id=${work.executionId}`,
				).toHaveLength(0);
				advanceFenceDuringEvent = false;
				archiveTarget.resourceFence++;
				archiveTarget.sourceResourceFence++;
				await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second'
				where id=${work.itemId} and status='processing'`;
				if (restartAfterDurableAck) {
					const claimed = await store.claim({
						schemaVersion: 1,
						itemId: work.itemId,
						workerId: "acked-before-restart",
						leaseDurationMs: 30_000,
					});
					if (claimed.outcome !== "claimed")
						throw new Error("Expected the open archive lease");
					const original = claimed.claim;
					expect(
						await events.persist({
							schemaVersion: 1,
							conversationId: work.conversationId,
							executionId: work.executionId,
							sessionGeneration: original.sessionGeneration,
							deliveryFence: original.executionDeliveryFence,
							adapterEventKey: "explicit-recovery-terminal",
							runtimeCursor: "explicit-recovery-cursor",
							occurredAt: "2026-11-20T10:06:21.000Z",
							event: { type: "execution.status", status: "completed" },
							dispatchLease: {
								schemaVersion: 1,
								itemId: work.itemId,
								leaseOwner: original.leaseOwner,
								deliveryFence: original.deliveryFence,
								archiveTarget,
							},
						}),
					).toMatchObject({ outcome: "accepted" });

					// A revocation while awaiting Host ACK may not authorize new progress.
					directoryActive = false;
					expect(
						await store.archiveOriginalTurn({
							claim: original,
							budgetMs: 10_000,
							acknowledgedCursor: "explicit-recovery-cursor",
							archiveTarget,
						}),
					).toBeNull();
					expect(
						(await observe()).at(-1)?.details.archive.acknowledgedCursor,
					).toBeNull();
					directoryActive = true;
					const ack = () =>
						store.archiveOriginalTurn({
							claim: original,
							budgetMs: 10_000,
							acknowledgedCursor: "explicit-recovery-cursor",
							archiveTarget,
						});
					const last = (await observe()).at(-1)?.details.archive;
					if (!last) throw new Error("Missing pending archive");
					const lastAuditId = `conversation.archive:${work.executionId}:${String(last.revision).padStart(16, "0")}`;
					for (const read of [1, 2] as const) {
						const [window] = await client<{ end_ms: number }[]>`
							update platform.audit_events set details=jsonb_set(details, '{archive,deadlineAtMs}',
								to_jsonb(floor(extract(epoch from clock_timestamp())*1000)::bigint + 900))
							where id=${lastAuditId}
							returning (details->'archive'->>'deadlineAtMs')::float8 as end_ms
						`;
						if (!window) throw new Error("Missing observation");
						const before = await observe();
						archiveReads = 0;
						pauseArchiveDirectory = async (attempt) => {
							if (attempt === read) await waitPast(window.end_ms);
						};
						try {
							if (read === 1) await expect(ack()).resolves.toBeNull();
							else
								await expect(ack()).rejects.toBeInstanceOf(StaleDispatchLease);
							expect(archiveReads).toBe(read);
							expect(await observe()).toEqual(before);
						} finally {
							pauseArchiveDirectory = undefined;
							await client`update platform.audit_events set details=jsonb_set(details, '{archive,deadlineAtMs}',
								to_jsonb(${last.deadlineAtMs}::bigint)) where id=${lastAuditId}`;
						}
					}
					const [ackLease] = await client<{ end_ms: number }[]>`
						update platform.outbox_items set lease_expires_at=clock_timestamp()+interval '1 second'
						where id=${work.itemId}
						returning floor(extract(epoch from lease_expires_at)*1000)::float8 as end_ms
					`;
					if (!ackLease) throw new Error("Missing open archive lease");
					const beforeLateLease = await observe();
					archiveReads = 0;
					pauseArchiveDirectory = async (read) => {
						if (read === 2) await waitPast(ackLease.end_ms);
					};
					try {
						await expect(ack()).rejects.toBeInstanceOf(StaleDispatchLease);
						expect(archiveReads).toBe(2);
						expect(await observe()).toEqual(beforeLateLease);
					} finally {
						pauseArchiveDirectory = undefined;
						await client`update platform.outbox_items set lease_expires_at=clock_timestamp()+interval '30 seconds' where id=${work.itemId}`;
					}
					expect(await ack()).toMatchObject({ status: "pending" });
					expect(
						(await observe()).at(-1)?.details.archive.acknowledgedCursor,
					).toBe("explicit-recovery-cursor");

					// After authorized ACK committed, revocation cannot overwrite that historical completion.
					directoryActive = false;
					await client`update platform.outbox_items set lease_expires_at=clock_timestamp()-interval '1 second'
					where id=${work.itemId} and status='processing'`;
				}
				expect((await run("continue-original")).outcome).toBe("accepted");
				expect(acknowledgements).toEqual(
					restartAfterDurableAck ? [] : ["explicit-recovery-cursor"],
				);
				expect(submissions).toBe(0);
				expect(await dispatchState(work)).toMatchObject({
					status: "succeeded",
					execution_status: "completed",
					execution_fence: 1,
				});
				const updated = await observe();
				expect(updated.slice(0, history.length)).toEqual(history);
				expect(updated.at(-1)?.details.archive).toMatchObject({
					status: "complete",
					deadlineAtMs: opened.deadlineAtMs,
				});
				const [terminal] =
					await client`select occurred_at from platform.conversation_events
				where execution_id=${work.executionId} and event_type='execution.status'`;
				expect(terminal?.occurred_at).toEqual(
					new Date("2026-11-20T10:06:21.000Z"),
				);
			} finally {
				await Promise.all([
					store.close(),
					executionTransaction.close(),
					legacyWorker.close(),
					workerWithoutFreshDirectory.close(),
					suspendedWriter.close(),
					eventsTransaction.close(),
				]);
			}
		},
		30_000,
	);

	it("Files4266fix2 bounds original terminal recovery when the original Host is absent after Sandbox stop", async () => {
		const work = await terminalWork();
		await client`update platform.conversation_executions
			set last_runtime_cursor='cursor-12',last_event_sequence=12
			where execution_id=${work.executionId}`;
		const store = open();
		let acknowledgements = 0;
		let submissions = 0;
		const host: ConversationRuntimeHostPortV1 =
			new FakeConversationRuntimeHostV1();
		host.dispatch = async () => {
			submissions++;
			throw new Error("Original Turn must not be replayed");
		};
		host.acknowledge = async () => {
			acknowledgements++;
			throw new ConversationRuntimeHostError(
				"RUNTIME_WORKLOAD_UNAVAILABLE",
				true,
			);
		};
		const useCase = createConversationDispatchUseCaseV1(
			{
				store,
				runtimeHost: host,
				authorization: {
					async authorize(input) {
						const decision = await isolationAuthorization.authorize(input);
						if (decision.outcome !== "allowed") return decision;
						return {
							...decision,
							authority: { ...decision.authority, controlOnly: true },
						};
					},
				},
				events: {
					async persist() {
						throw new Error("No original Host event is available");
					},
				},
			},
			{ retryDelayMs: 0, maxRecoveryAttempts: 3, recoveryBudgetMs: 1 },
		);
		try {
			const outcomes = [];
			for (let i = 0; i < 6; i++) {
				outcomes.push(
					(
						await useCase.dispatch({
							schemaVersion: 1,
							itemId: work.itemId,
							workerId: "terminal-recovery",
						})
					).outcome,
				);
			}
			const [row] =
				await client`select status, attempt_count from platform.outbox_items where id=${work.itemId}`;
			expect((await dispatchState(work))?.execution_status).toBe("completed");
			expect(submissions).toBe(0);
			expect(
				await client`select event_id from platform.conversation_events where execution_id=${work.executionId}`,
			).toHaveLength(0);
			expect(outcomes).toContain("rejected");
			expect(row?.status).not.toBe("retry_scheduled");
		} finally {
			await store.close();
		}
	});
	it.each([true, false])(
		"bounds terminal archive target failure across restart with terminal source=%s (#4266)",
		async (hasTerminalProof) => {
			const work = await terminalWork();
			await client`update platform.conversation_executions
				set last_runtime_cursor='cursor-12',last_event_sequence=12
				where execution_id=${work.executionId}`;
			if (!hasTerminalProof)
				await client`delete from platform.audit_events
					where target_id=${work.executionId} and action='conversation.runtime.terminal.observed'`;
			for (const [sequence, payload] of [
				[
					11,
					{
						type: "execution.operation",
						fact: {
							kind: "tool",
							toolId: "shell",
							operationRef: "original-tool",
							attemptRef: "original-attempt",
							phase: "intent",
						},
					},
				],
				[12, { type: "execution.status", status: "unknown" }],
			] as const) {
				await client`insert into platform.conversation_events (event_id,conversation_id,execution_id,adapter_event_key,sequence,conversation_cursor,event_type,event_payload,event_digest,runtime_cursor,occurred_at,source)
					values (${`original:${work.executionId}:${sequence}`},${work.conversationId},${work.executionId},${`original-${sequence}`},${sequence},${sequence},${payload.type},${client.json(payload)},${createHash("sha256").update(JSON.stringify(payload)).digest("hex")},${`cursor-${sequence}`},'2026-11-20T10:06:20Z','runtime')`;
			}
			const originalEvents =
				await client`select * from platform.conversation_events where execution_id=${work.executionId} order by sequence`;
			let submissions = 0;
			let reads = 0;
			let acknowledgements = 0;
			let store = open();
			const host = isolationHost(work, {
				async recoverOriginalStatus() {
					throw new ConversationRuntimeHostError(
						"RUNTIME_WORKLOAD_UNAVAILABLE",
						true,
					);
				},
				async dispatch() {
					submissions++;
					throw new Error("Do not replay the original Turn");
				},
				events() {
					reads++;
					throw new ConversationRuntimeHostError(
						"RUNTIME_WORKLOAD_UNAVAILABLE",
						true,
					);
				},
				async acknowledge() {
					acknowledgements++;
					throw new ConversationRuntimeHostError(
						"RUNTIME_WORKLOAD_UNAVAILABLE",
						true,
					);
				},
			});
			const dispatch = async (workerId: string) =>
				createConversationDispatchUseCaseV1(
					{
						store,
						runtimeHost: host,
						authorization: isolationAuthorization,
						events: {
							async persist() {
								throw new Error("No original Host events available");
							},
						},
					},
					{ recoveryBudgetMs: 300, retryDelayMs: 0 },
				).dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId,
				});
			try {
				expect(await dispatch("before-restart")).toMatchObject({
					outcome: "retry",
				});
				const [initial] = await client`select details from platform.audit_events
					where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
				expect(initial?.details.archive.status).toBe("pending");
				await store.close();
				store = open();
				await client`select pg_sleep(0.35)`;
				await dispatch("after-restart");
				const state = await dispatchState(work);
				expect(state?.execution_status).toBe("completed");
				expect(state?.status).toBe("failed");
				const [latest] = await client`select details from platform.audit_events
					where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
				expect(latest?.details.archive.status).toBe("unavailable");
				expect(latest?.details.archive.deadlineAtMs).toBe(
					initial?.details.archive.deadlineAtMs,
				);
				expect(latest?.details.binding.terminalSourceRef === null).toBe(
					!hasTerminalProof,
				);
				expect(
					(
						await client`select payload->>'errorCode' as code from platform.persisted_events where stream_id=${`outbox:${work.itemId}`} and event_type='outbox.failed' order by sequence desc limit 1`
					)[0]?.code,
				).toBe("RUNTIME_EVENT_ARCHIVE_UNAVAILABLE");
				expect(
					(
						await client`select last_runtime_cursor,last_event_sequence from platform.conversation_executions where execution_id=${work.executionId}`
					)[0],
				).toMatchObject({
					last_runtime_cursor: "cursor-12",
					last_event_sequence: "12",
				});
				expect(
					await client`select * from platform.conversation_events where execution_id=${work.executionId} order by sequence`,
				).toEqual(originalEvents);
				expect(submissions).toBe(0);
				expect(reads).toBe(0);
				expect(acknowledgements).toBe(hasTerminalProof ? 1 : 0);
			} finally {
				await store.close();
			}
		},
	);
	it("recovers a missing terminal source before events and ACK without extending its original budget (#4266)", async () => {
		const work = await terminalWork();
		await client`delete from platform.audit_events where target_id=${work.executionId} and action='conversation.runtime.terminal.observed'`;
		const store = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		let reachable = false;
		let statusReads = 0;
		let submissions = 0;
		const acknowledgements: string[] = [];
		const host = isolationHost(work, {
			async recoverOriginalStatus() {
				statusReads++;
				if (!reachable)
					throw new ConversationRuntimeHostError(
						"RUNTIME_WORKLOAD_UNAVAILABLE",
						true,
					);
				return {
					schemaVersion: 2,
					hostSessionRef: "original-host",
					executionId: work.executionId,
					outcome: "found",
					status: "completed",
				};
			},
			async dispatch() {
				submissions++;
				throw new Error("No original Turn replay");
			},
			async *events() {
				const [proof] =
					await client`select id from platform.audit_events where target_id=${work.executionId} and action='conversation.runtime.terminal.observed'`;
				expect(proof).toBeDefined();
				yield {
					schemaVersion: 1,
					type: "completed",
					executionId: work.executionId,
					adapterEventKey: "restored-terminal",
					cursor: "restored-cursor",
					occurredAt: "2026-11-20T10:06:21.000Z",
					payload: { status: "completed" },
				};
			},
			async acknowledge(request) {
				acknowledgements.push(request.confirmedCursor);
			},
		});
		const useCase = createConversationDispatchUseCaseV1(
			{
				store,
				runtimeHost: host,
				authorization: isolationAuthorization,
				events: createConversationEventUseCaseV1({ transaction }),
			},
			{ recoveryBudgetMs: 5000, retryDelayMs: 0 },
		);
		const dispatch = () =>
			useCase.dispatch({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "source-recovery",
			});
		try {
			expect(await dispatch()).toMatchObject({ outcome: "retry" });
			const read = () =>
				client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id`;
			const before = (await read())[0]?.details;
			expect(before?.binding.terminalSourceRef).toBeNull();
			reachable = true;
			expect(await dispatch()).toMatchObject({ outcome: "accepted" });
			const history = await read();
			expect(history[0]?.details.binding.terminalSourceRef).toBeNull();
			const after = history.at(-1)?.details;
			expect(after?.binding.terminalSourceRef).toBeTruthy();
			expect(after?.archive).toMatchObject({
				status: "complete",
				startedAtMs: before.archive.startedAtMs,
				deadlineAtMs: before.archive.deadlineAtMs,
			});
			expect(await dispatchState(work)).toMatchObject({
				status: "succeeded",
				execution_status: "completed",
				execution_fence: 1,
			});
			expect(acknowledgements).toEqual(["restored-cursor"]);
			expect(statusReads).toBe(2);
			expect(submissions).toBe(0);
			expect(
				(
					await client`select occurred_at from platform.conversation_events where execution_id=${work.executionId} and event_type='execution.status'`
				)[0]?.occurred_at,
			).toEqual(new Date("2026-11-20T10:06:21.000Z"));
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});
	it.each([false, true])(
		"Files4325M1 permits original PVC observation enrichment without resetting archive expiry (prior shape=%s)",
		async (priorShape) => {
			const work = await terminalWork();
			const [original] =
				await client`select resource_observation->'resources' as resources from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`;
			const pvc = original!.resources.find(
				(r: { kind: string }) => r.kind === "PersistentVolumeClaim",
			);
			await client`update platform.session_sandbox_allocations set resource_observation=null where conversation_id=${work.conversationId}`;
			const current = await claim(work.itemId);
			try {
				if (current.decision.outcome !== "claimed")
					throw new Error("Expected original claim");
				expect(
					await current.store.archiveOriginalTurn({
						claim: current.decision.claim,
						budgetMs: 300,
					}),
				).toMatchObject({ status: "pending" });
				if (priorShape)
					await client`update platform.audit_events set details=details #- '{binding,pvcLocation}' where target_id=${work.executionId} and action='conversation.archive.observed'`;
				const [before] =
					await client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
				await client`update platform.session_sandbox_allocations set resource_observation=${client.json({ status: "stopped", resources: [pvc] })} where conversation_id=${work.conversationId}`;
				await client`select pg_sleep(0.35)`;
				expect(
					await current.store.archiveOriginalTurn({
						claim: current.decision.claim,
						budgetMs: 999999,
					}),
				).toMatchObject({ status: "unavailable", remainingMs: 0 });
				const [after] =
					await client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
				expect(after!.details.archive.deadlineAtMs).toBe(
					before!.details.archive.deadlineAtMs,
				);
				expect(after!.details.archive.lastProgressAtMs).toBeNull();
				expect(after!.details.binding.pvc).toEqual({
					name: pvc.name,
					namespace: pvc.namespace,
					uid: pvc.uid,
				});
				expect(await dispatchState(work)).toMatchObject({
					status: "failed",
					execution_status: "completed",
				});
			} finally {
				await current.store.close();
			}
		},
	);
	it.each(["name", "namespace", "uid"] as const)(
		"Files4325M1 rejects an observed PVC %s replacement",
		async (field) => {
			const work = await terminalWork();
			const current = await claim(work.itemId);
			try {
				if (current.decision.outcome !== "claimed")
					throw new Error("Expected original claim");
				await current.store.archiveOriginalTurn({
					claim: current.decision.claim,
					budgetMs: 1000,
				});
				const [allocation] =
					await client`select resource_observation from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`;
				const observation = allocation!.resource_observation;
				observation.resources = observation.resources.map(
					(r: { kind: string }) =>
						r.kind === "PersistentVolumeClaim"
							? { ...r, [field]: "replacement" }
							: r,
				);
				await client`update platform.session_sandbox_allocations set resource_observation=${client.json(observation)} where conversation_id=${work.conversationId}`;
				expect(
					await current.store.archiveOriginalTurn({
						claim: current.decision.claim,
						budgetMs: 1000,
					}),
				).toBeNull();
				expect(await dispatchState(work)).toMatchObject({
					status: "processing",
					execution_status: "completed",
				});
			} finally {
				await current.store.close();
			}
		},
	);

	it("Files4266archive fixes an absolute budget across claims/restarts and preserves the result and query gap", async () => {
		const work = await terminalWork();
		let store = open();
		try {
			const first = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "archive-first",
				leaseDurationMs: 30000,
			});
			if (first.outcome !== "claimed")
				throw new Error("Missing original claim");
			expect(
				await store.archiveOriginalTurn({ claim: first.claim, budgetMs: 1000 }),
			).toMatchObject({ status: "pending" });
			const read = () =>
				client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by occurred_at desc,id desc limit 1`;
			const before = (await read())[0]!.details;
			await store.retry({
				claim: first.claim,
				retryDelayMs: 0,
				errorCode: "RUNTIME_WORKLOAD_UNAVAILABLE",
				transition: {},
			});
			await store.close();
			store = open();
			const second = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "archive-restart",
				leaseDurationMs: 30000,
			});
			if (second.outcome !== "claimed")
				throw new Error("Missing recovery claim");
			for (const change of [
				{ actorId: "other" },
				{ agentId: "other" },
				{ conversationId: "other" },
				{ sessionGeneration: 2 },
				{ executionDeliveryFence: 2 },
				{ deliveryFence: second.claim.deliveryFence + 1 },
			]) {
				let denied = false;
				try {
					denied =
						(await store.archiveOriginalTurn({
							claim: { ...second.claim, ...change },
							budgetMs: 1000,
						})) === null;
				} catch (error) {
					expect(error).toBeInstanceOf(TypeError);
					denied = true;
				}
				expect(denied).toBe(true);
			}
			expect(
				await store.archiveOriginalTurn({
					claim: second.claim,
					budgetMs: 86400000,
				}),
			).toMatchObject({ status: "pending" });
			const after = (await read())[0]!.details;
			expect({ ...after.archive, revision: before.archive.revision }).toEqual(
				before.archive,
			);
			expect(after.binding).toEqual(before.binding);
			// Spend the actual persisted deadline without altering its record.
			await client`select pg_sleep(1.05)`;
			expect(
				await store.archiveOriginalTurn({
					claim: second.claim,
					budgetMs: 86400000,
				}),
			).toMatchObject({ status: "unavailable" });
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "completed",
				execution_fence: 1,
			});
			const final = (await read())[0]!.details;
			expect(final.archive.deadlineAtMs).toBe(before.archive.deadlineAtMs);
			expect(final.binding).toEqual(before.binding);
			expect(
				await client`select event_id from platform.conversation_events where execution_id=${work.executionId}`,
			).toHaveLength(0);
			const query = new PostgresConversationQueryV1({ databaseUrl });
			try {
				const detail = await query.get(
					{ actorId: "actor-dispatch", channelId: "web" },
					work.conversationId,
				);
				expect(
					detail?.executions.find((e) => e.executionId === work.executionId)
						?.archive?.status,
				).toBe("unavailable");
				expect(
					await query.get(
						{ actorId: "foreign", channelId: "web" },
						work.conversationId,
					),
				).toBeUndefined();
				expect(
					await query.getArchives(
						{ actorId: "actor-dispatch", channelId: "web" },
						work.conversationId,
					),
				).toEqual([
					{
						executionId: work.executionId,
						archive: {
							schemaVersion: 1,
							status: "unavailable",
							deadlineAt: new Date(final.archive.deadlineAtMs).toISOString(),
						},
					},
				]);
				expect(
					await query.getArchives(
						{ actorId: "foreign", channelId: "web" },
						work.conversationId,
					),
				).toBeUndefined();
			} finally {
				await query.close();
			}
		} finally {
			await store.close();
		}
	});

	it("rejects foreign bindings while an original terminal source is missing (#4266)", async () => {
		const work = await terminalWork();
		await client`delete from platform.audit_events where target_id=${work.executionId} and action='conversation.runtime.terminal.observed'`;
		const current = await claim(work.itemId);
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			const original = current.decision.claim;
			expect(
				await current.store.archiveOriginalTurn({
					claim: original,
					budgetMs: 1000,
					targetUnavailable: true,
				}),
			).toMatchObject({ status: "pending", terminalSourceVerified: false });
			expect(
				await current.store.archiveOriginalTurn({
					claim: original,
					budgetMs: 1000,
					pendingCursor: "unconfirmed-tail",
				}),
			).toBeNull();
			expect(
				await current.store.archiveOriginalTurn({
					claim: original,
					budgetMs: 1000,
					complete: true,
				}),
			).toBeNull();
			for (const change of [
				{ actorId: "other" },
				{ agentId: "other" },
				{ conversationId: "other" },
				{ sessionGeneration: 2 },
				{ executionDeliveryFence: 2 },
				{ deliveryFence: original.deliveryFence + 1 },
			]) {
				let denied = false;
				try {
					denied =
						(await current.store.archiveOriginalTurn({
							claim: { ...original, ...change },
							budgetMs: 1000,
							targetUnavailable: true,
						})) === null;
				} catch (error) {
					expect(error).toBeInstanceOf(TypeError);
					denied = true;
				}
				expect(denied).toBe(true);
			}
			expect(await dispatchState(work)).toMatchObject({
				status: "processing",
				execution_status: "completed",
			});
		} finally {
			await current.store.close();
		}
	});

	it("Files4266archive completes only after the real terminal event commits and its cursor is ACKed", async () => {
		const work = await terminalWork();
		const store = open();
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		const acknowledged: string[] = [];
		const host = isolationHost(work, {
			async *events() {
				yield {
					schemaVersion: 1,
					type: "completed",
					executionId: work.executionId,
					adapterEventKey: "real-terminal",
					cursor: "terminal-cursor",
					occurredAt: "2026-11-20T23:00:00.000Z",
					payload: { status: "completed" },
				};
			},
			async acknowledge(request) {
				const [row] =
					await client`select last_runtime_cursor from platform.conversation_executions where execution_id=${work.executionId}`;
				expect(row?.last_runtime_cursor).toBe(request.confirmedCursor);
				acknowledged.push(request.confirmedCursor);
			},
		});
		try {
			const useCase = createConversationDispatchUseCaseV1({
				store,
				runtimeHost: host,
				events,
				authorization: {
					async authorize(input) {
						const decision = await isolationAuthorization.authorize(input);
						return decision.outcome === "allowed"
							? {
									...decision,
									authority: { ...decision.authority, controlOnly: true },
								}
							: decision;
					},
				},
			});
			expect(
				await useCase.dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "archive-complete",
				}),
			).toMatchObject({ outcome: "accepted" });
			expect(acknowledged).toContain("terminal-cursor");
			expect(await dispatchState(work)).toMatchObject({
				status: "succeeded",
				execution_status: "completed",
				execution_fence: 1,
			});
			const [record] =
				await client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
			expect(record?.details.archive).toMatchObject({
				status: "complete",
				cursor: "terminal-cursor",
				acknowledgedCursor: "terminal-cursor",
			});
			expect(
				await client`select event_type,event_payload,occurred_at from platform.conversation_events where execution_id=${work.executionId}`,
			).toEqual([
				{
					event_type: "execution.status",
					event_payload: {
						type: "execution.status",
						status: "completed",
					},
					occurred_at: new Date("2026-11-20T23:00:00.000Z"),
				},
			]);
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});

	it("Files4325M2 preserves committed terminal and ACK when final disposition arrives late", async () => {
		const work = await terminalWork();
		const store = open();
		const checkpoint = store.archiveOriginalTurn.bind(store);
		store.archiveOriginalTurn = async (input) => {
			if (input.complete) {
				const [record] =
					await client`select details from platform.audit_events where action='conversation.archive.observed' and target_id=${work.executionId} order by id desc limit 1`;
				const [clock] =
					await client`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
				expect(record!.details.archive.acknowledgedCursor).toBe(
					"terminal-cursor",
				);
				expect(clock!.now).toBeLessThan(record!.details.archive.deadlineAtMs);
				await client`select pg_sleep(0.55)`;
			}
			return checkpoint({ ...input, budgetMs: 500 });
		};
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		const acknowledged: string[] = [];
		const host = isolationHost(work, {
			async *events() {
				yield {
					schemaVersion: 1,
					type: "completed",
					executionId: work.executionId,
					adapterEventKey: "real-terminal",
					cursor: "terminal-cursor",
					occurredAt: "2026-11-20T23:00:00.000Z",
					payload: { status: "completed" },
				};
			},
			async acknowledge(request) {
				const [row] =
					await client`select last_runtime_cursor from platform.conversation_executions where execution_id=${work.executionId}`;
				expect(row?.last_runtime_cursor).toBe(request.confirmedCursor);
				acknowledged.push(request.confirmedCursor);
			},
		});
		try {
			const useCase = createConversationDispatchUseCaseV1({
				store,
				runtimeHost: host,
				events,
				authorization: {
					async authorize(input) {
						const decision = await isolationAuthorization.authorize(input);
						return decision.outcome === "allowed"
							? {
									...decision,
									authority: { ...decision.authority, controlOnly: true },
								}
							: decision;
					},
				},
			});
			expect(
				await useCase.dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "archive-complete",
				}),
			).toMatchObject({ outcome: "accepted" });
			expect(acknowledged).toContain("terminal-cursor");
			expect(await dispatchState(work)).toMatchObject({
				status: "succeeded",
				execution_status: "completed",
				execution_fence: 1,
			});
			const [record] =
				await client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
			expect(record?.details.archive).toMatchObject({
				status: "complete",
				cursor: "terminal-cursor",
				acknowledgedCursor: "terminal-cursor",
			});
			expect(
				await client`select event_type,event_payload,occurred_at from platform.conversation_events where execution_id=${work.executionId}`,
			).toEqual([
				{
					event_type: "execution.status",
					event_payload: {
						type: "execution.status",
						status: "completed",
					},
					occurred_at: new Date("2026-11-20T23:00:00.000Z"),
				},
			]);
		} finally {
			await Promise.all([store.close(), transaction.close()]);
		}
	});

	it("bounds enum-only legacy terminal verification without fabricating source or target failure (#4266)", async () => {
		const work = await terminalWork();
		await client`delete from platform.audit_events where id=${`conversation.runtime.terminal:${work.executionId}:1`}`;
		const current = await claim(work.itemId);
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			expect(
				await current.store.archiveOriginalTurn({
					claim: current.decision.claim,
					budgetMs: 1,
				}),
			).toMatchObject({ status: "pending", terminalSourceVerified: false });
			expect(await dispatchState(work)).toMatchObject({
				status: "processing",
				execution_status: "completed",
			});
			const [record] =
				await client`select details from platform.audit_events where action='conversation.archive.observed' and target_id=${work.executionId} order by id desc limit 1`;
			expect(record?.details.binding.terminalSourceRef).toBeNull();
			expect(record?.details.targetUnavailable).toBe(false);
			await client`select pg_sleep(0.02)`;
			expect(
				await current.store.archiveOriginalTurn({
					claim: current.decision.claim,
					budgetMs: 99999,
				}),
			).toMatchObject({
				status: "pending",
				remainingMs: 0,
				terminalSourceVerified: false,
			});
			expect(
				await current.store.archiveOriginalTurn({
					claim: current.decision.claim,
					budgetMs: 99999,
					targetUnavailable: true,
				}),
			).toMatchObject({ status: "unavailable", terminalSourceVerified: false });
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "completed",
			});
		} finally {
			await current.store.close();
		}
	});

	it("Files4266archive excludes over 1000 settled executions from the bounded active-gap snapshot", async () => {
		const work = await terminalWork();
		const current = await claim(work.itemId);
		const query = new PostgresConversationQueryV1({ databaseUrl });
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			await current.store.archiveOriginalTurn({
				claim: current.decision.claim,
				budgetMs: 1,
			});
			await client`select pg_sleep(0.005)`;
			await current.store.archiveOriginalTurn({
				claim: current.decision.claim,
				budgetMs: 1,
			});
			await client`insert into platform.conversation_executions
			 select (jsonb_populate_record(null::platform.conversation_executions,to_jsonb(e)||jsonb_build_object('execution_id',e.execution_id||':settled:'||n,'turn_id',e.turn_id||':settled:'||n))).*
			 from platform.conversation_executions e cross join generate_series(1,1001) n where e.execution_id=${work.executionId}`;
			await client`insert into platform.audit_events(id,trace_id,actor_type,actor_id,action,target_type,target_id,agent_id,outcome,details)
			 select 'conversation.archive:'||e.execution_id||':0000000000000001','settled-test','system','worker','conversation.archive.observed','execution',e.execution_id,e.agent_id,'succeeded',
			 jsonb_set(jsonb_set(original.details,'{binding,executionId}',to_jsonb(e.execution_id)),'{archive,status}','"complete"'::jsonb)
			 from platform.conversation_executions e cross join lateral (select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1) original
			 where e.conversation_id=${work.conversationId} and e.execution_id<>${work.executionId}`;
			expect(
				await query.getArchives(
					{ actorId: "actor-dispatch", channelId: "web" },
					work.conversationId,
				),
			).toEqual([
				expect.objectContaining({
					executionId: work.executionId,
					archive: expect.objectContaining({ status: "unavailable" }),
				}),
			]);
		} finally {
			await Promise.all([current.store.close(), query.close()]);
		}
	}, 15_000);

	it("Files4325M3 rechecks database time after audit waiting before returning a read budget", async () => {
		const work = await terminalWork();
		const current = await claim(work.itemId);
		await client`create function platform.archive_wait_fix1() returns trigger language plpgsql as $$ begin if NEW.action='conversation.archive.observed' then perform pg_sleep(0.15); end if; return NEW; end $$`;
		await client`create trigger archive_wait_fix1 before insert on platform.audit_events for each row execute function platform.archive_wait_fix1()`;
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			const result = await current.store.archiveOriginalTurn({
				claim: current.decision.claim,
				budgetMs: 50,
			});
			const [row] =
				await client`select details from platform.audit_events where target_id=${work.executionId} and action='conversation.archive.observed' order by id desc limit 1`;
			const [clock] =
				await client`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
			expect(clock!.now).toBeGreaterThanOrEqual(
				row!.details.archive.deadlineAtMs,
			);
			expect(result).toMatchObject({ status: "unavailable", remainingMs: 0 });
			expect(
				row!.details.archive.deadlineAtMs - row!.details.archive.startedAtMs,
			).toBe(50);
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "completed",
			});
		} finally {
			await client`drop trigger archive_wait_fix1 on platform.audit_events`;
			await client`drop function platform.archive_wait_fix1()`;
			await current.store.close();
		}
	});

	it.each([
		[false, true],
		[true, true],
		[false, false],
	] as const)(
		"Files4325R2 restores durable completion after Worker restart past the original deadline (known tail=%s, source=%s)",
		async (knownTail, hasTerminalProof) => {
			const work = await terminalWork();
			if (!hasTerminalProof)
				await client`delete from platform.audit_events where target_id=${work.executionId} and action='conversation.runtime.terminal.observed'`;
			let store = open();
			const transaction = new PostgresConversationEventTransactionV1({
				databaseUrl,
			});
			const events = createConversationEventUseCaseV1({ transaction });
			try {
				const first = await store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "before-restart",
					leaseDurationMs: 30000,
				});
				if (first.outcome !== "claimed")
					throw new Error("Expected original claim");
				const c = first.claim;
				await store.archiveOriginalTurn({ claim: c, budgetMs: 500 });
				expect(
					await events.persist({
						schemaVersion: 1,
						conversationId: c.conversationId,
						executionId: c.executionId,
						sessionGeneration: c.sessionGeneration,
						deliveryFence: c.executionDeliveryFence,
						adapterEventKey: "real-terminal",
						runtimeCursor: "terminal-cursor",
						occurredAt: "2026-11-20T23:00:00.000Z",
						event: { type: "execution.status", status: "completed" },
						transition: {
							executionStatus: "completed",
							conversationStatus: "ready",
						},
						dispatchLease: {
							schemaVersion: 1,
							itemId: c.itemId,
							leaseOwner: c.leaseOwner,
							deliveryFence: c.deliveryFence,
						},
					}),
				).toMatchObject({ outcome: "accepted" });
				expect(
					await store.archiveOriginalTurn({
						claim: c,
						budgetMs: 500,
						acknowledgedCursor: "terminal-cursor",
					}),
				).toMatchObject({ status: "pending" });
				const [before] =
					await client`select details from platform.audit_events where action='conversation.archive.observed' and target_id=${work.executionId} order by id desc limit 1`;
				const [clock] =
					await client`select floor(extract(epoch from clock_timestamp())*1000)::float8 as now`;
				expect(before!.details.archive.acknowledgedCursor).toBe(
					"terminal-cursor",
				);
				expect(clock!.now).toBeLessThan(before!.details.archive.deadlineAtMs);
				if (knownTail) {
					expect(
						await store.archiveOriginalTurn({
							claim: c,
							budgetMs: 500,
							pendingCursor: "uncommitted-tail",
						}),
					).toMatchObject({ status: "pending" });
				}
				await store.retry({
					claim: c,
					retryDelayMs: 0,
					errorCode: "RUNTIME_STREAM_INCOMPLETE",
					transition: {},
				});
				await store.close();
				store = open();
				await client`select pg_sleep(0.55)`;
				const next = await store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "after-restart",
					leaseDurationMs: 30000,
				});
				if (next.outcome !== "claimed")
					throw new Error("Expected same original key after restart");
				expect(next.claim.executionDeliveryFence).toBe(
					c.executionDeliveryFence,
				);
				expect(next.claim.deliveryFence).toBeGreaterThan(c.deliveryFence);
				expect(
					await store.archiveOriginalTurn({
						claim: next.claim,
						budgetMs: 999999,
					}),
				).toMatchObject({
					status: knownTail ? "unavailable" : "complete",
					remainingMs: 0,
				});
				expect(await dispatchState(work)).toMatchObject({
					status: knownTail ? "failed" : "succeeded",
					execution_status: "completed",
					execution_fence: 1,
				});
				const [after] =
					await client`select details from platform.audit_events where action='conversation.archive.observed' and target_id=${work.executionId} order by id desc limit 1`;
				expect(after!.details.archive.deadlineAtMs).toBe(
					before!.details.archive.deadlineAtMs,
				);
				expect(after!.details.archive.acknowledgedCursor).toBe(
					"terminal-cursor",
				);
				expect(
					await client`select event_id from platform.conversation_events where execution_id=${work.executionId}`,
				).toHaveLength(1);
			} finally {
				await Promise.all([store.close(), transaction.close()]);
			}
		},
	);

	it("Files4325M2 does not accept an unrecorded ACK first supplied after the original deadline", async () => {
		const work = await terminalWork();
		const current = await claim(work.itemId);
		const transaction = new PostgresConversationEventTransactionV1({
			databaseUrl,
		});
		const events = createConversationEventUseCaseV1({ transaction });
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			const c = current.decision.claim;
			await current.store.archiveOriginalTurn({ claim: c, budgetMs: 100 });
			expect(
				await events.persist({
					schemaVersion: 1,
					conversationId: c.conversationId,
					executionId: c.executionId,
					sessionGeneration: c.sessionGeneration,
					deliveryFence: c.executionDeliveryFence,
					adapterEventKey: "real-terminal",
					runtimeCursor: "terminal-cursor",
					occurredAt: "2026-11-20T23:00:00.000Z",
					event: { type: "execution.status", status: "completed" },
					transition: {
						executionStatus: "completed",
						conversationStatus: "ready",
					},
					dispatchLease: {
						schemaVersion: 1,
						itemId: c.itemId,
						leaseOwner: c.leaseOwner,
						deliveryFence: c.deliveryFence,
					},
				}),
			).toMatchObject({ outcome: "accepted" });
			await client`select pg_sleep(0.12)`;
			expect(
				await current.store.archiveOriginalTurn({
					claim: c,
					budgetMs: 999999,
					acknowledgedCursor: "terminal-cursor",
					complete: true,
				}),
			).toMatchObject({ status: "unavailable", remainingMs: 0 });
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "completed",
			});
		} finally {
			await Promise.all([current.store.close(), transaction.close()]);
		}
	});
	it("Files4325M1 retains the original known PVC when an observation is temporarily absent", async () => {
		const work = await terminalWork();
		const current = await claim(work.itemId);
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			await current.store.archiveOriginalTurn({
				claim: current.decision.claim,
				budgetMs: 300,
			});
			const [before] =
				await client`select details from platform.audit_events where action='conversation.archive.observed' and target_id=${work.executionId} order by id desc limit 1`;
			await client`update platform.session_sandbox_allocations set resource_observation=null where conversation_id=${work.conversationId}`;
			await client`select pg_sleep(0.35)`;
			expect(
				await current.store.archiveOriginalTurn({
					claim: current.decision.claim,
					budgetMs: 999999,
				}),
			).toMatchObject({ status: "unavailable", remainingMs: 0 });
			const [after] =
				await client`select details from platform.audit_events where action='conversation.archive.observed' and target_id=${work.executionId} order by id desc limit 1`;
			expect(after!.details.binding.pvc).toEqual(before!.details.binding.pvc);
		} finally {
			await current.store.close();
		}
	});

	it("Files4325M1 refuses a different PVC location even before its first UID observation", async () => {
		const work = await terminalWork();
		const current = await claim(work.itemId);
		const [row] =
			await client`select resource_observation from platform.session_sandbox_allocations where conversation_id=${work.conversationId}`;
		const pvc = row!.resource_observation.resources.find(
			(r: { kind: string }) => r.kind === "PersistentVolumeClaim",
		);
		await client`update platform.session_sandbox_allocations set resource_observation=null where conversation_id=${work.conversationId}`;
		try {
			if (current.decision.outcome !== "claimed")
				throw new Error("Expected original claim");
			await current.store.archiveOriginalTurn({
				claim: current.decision.claim,
				budgetMs: 1000,
			});
			await client`update platform.session_sandbox_allocations set resource_policy=jsonb_set(resource_policy,'{namespace}','"replacement"'::jsonb),resource_observation=${client.json({ status: "stopped", resources: [{ ...pvc, namespace: "replacement" }] })} where conversation_id=${work.conversationId}`;
			expect(
				await current.store.archiveOriginalTurn({
					claim: current.decision.claim,
					budgetMs: 1000,
				}),
			).toBeNull();
		} finally {
			await current.store.close();
		}
	});

	it("Files4325M3 does not start a Runtime read after the checkpoint return consumed its remainder", async () => {
		const work = await terminalWork();
		await client`update platform.conversation_executions set last_runtime_cursor='cursor-12',last_event_sequence=12 where execution_id=${work.executionId}`;
		const store = open();
		const checkpoint = store.archiveOriginalTurn.bind(store);
		let acknowledgements = 0;
		store.archiveOriginalTurn = async (input) => {
			const result = await checkpoint({ ...input, budgetMs: 50 });
			if (result?.status === "pending") await client`select pg_sleep(0.15)`;
			return result;
		};
		const host = isolationHost(work, {
			async acknowledge() {
				acknowledgements++;
				throw new ConversationRuntimeHostError(
					"RUNTIME_WORKLOAD_UNAVAILABLE",
					true,
				);
			},
		});
		const useCase = createConversationDispatchUseCaseV1(
			{
				store,
				runtimeHost: host,
				authorization: {
					async authorize(input) {
						const decision = await isolationAuthorization.authorize(input);
						return decision.outcome === "allowed"
							? {
									...decision,
									authority: { ...decision.authority, controlOnly: true },
								}
							: decision;
					},
				},
				events: {
					async persist() {
						throw new Error("No original event available");
					},
				},
			},
			{ retryDelayMs: 0 },
		);
		try {
			for (let i = 0; i < 3; i++)
				await useCase.dispatch({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "archive-return-wait",
				});
			expect(acknowledgements).toBe(0);
			expect(await dispatchState(work)).toMatchObject({
				status: "failed",
				execution_status: "completed",
			});
		} finally {
			await store.close();
		}
	});

	it("Files4266archive rolls back failure disposition when required audit cannot commit", async () => {
		const work = await terminalWork();
		const store = open();
		try {
			const claimed = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "archive-audit",
				leaseDurationMs: 30000,
			});
			if (claimed.outcome !== "claimed")
				throw new Error("Missing original claim");
			await store.archiveOriginalTurn({ claim: claimed.claim, budgetMs: 20 });
			await client`select pg_sleep(0.04)`;
			await client.unsafe(
				"create function platform.archive_audit_failure() returns trigger language plpgsql as $$ begin if NEW.action='conversation.archive.observed' then raise exception 'synthetic audit failure'; end if; return NEW; end $$",
			);
			await client.unsafe(
				"create trigger archive_audit_failure before insert on platform.audit_events for each row execute function platform.archive_audit_failure()",
			);
			try {
				await expect(
					store.archiveOriginalTurn({ claim: claimed.claim, budgetMs: 20 }),
				).rejects.toThrow();
			} finally {
				await client.unsafe(
					"drop trigger archive_audit_failure on platform.audit_events",
				);
				await client.unsafe("drop function platform.archive_audit_failure()");
			}
			expect(await dispatchState(work)).toMatchObject({
				status: "processing",
				execution_status: "completed",
			});
			expect(
				await store.archiveOriginalTurn({ claim: claimed.claim, budgetMs: 20 }),
			).toMatchObject({ status: "unavailable" });
		} finally {
			await store.close();
		}
	});
	it("preserves original acceptance, digest and fence while only the outbox lease advances", async () => {
		const work = await terminalWork();
		const before = await savedPreparationPins(work.executionId);
		const store = open();
		try {
			expect(
				(await store.findDispatchable({ limit: 256 })).some(
					(i) => i.itemId === work.itemId,
				),
			).toBe(true);
			const result = await store.claim({
				schemaVersion: 1,
				itemId: work.itemId,
				workerId: "terminal-worker",
				leaseDurationMs: 30_000,
			});
			expect(result.outcome).toBe("claimed");
			if (result.outcome !== "claimed") throw new Error("Expected claim");
			expect(result.claim).toMatchObject({
				executionDeliveryFence: 1,
				deliveryFence: 2,
				hostSessionRef: "original-host",
				runtimeCursor: null,
			});
			expect(await savedPreparationPins(work.executionId)).toEqual(before);
			const state = await store.readRuntimeState({ claim: result.claim });
			expect(state?.originalOperationDigest).toBe(
				before?.original_operation_digest,
			);
			const drifts = [
				{ actorId: "other-user" },
				{ agentId: "other-agent" },
				{ conversationId: "other-conversation" },
				{ sessionGeneration: 2 },
				{ executionDeliveryFence: 2 },
				{ deliveryFence: 3 },
				{ sandbox: { ...result.claim.sandbox!, sandboxId: "other-sandbox" } },
			];
			for (const drift of drifts) {
				let state: unknown = null;
				try {
					state = await store.readRuntimeState({
						claim: { ...result.claim, ...drift },
					});
				} catch (error) {
					expect(error).toBeInstanceOf(TypeError);
				}
				expect(state).toBeNull();
			}
		} finally {
			await store.close();
		}
	});
	it.each(["host", "turn", "generation", "fence"] as const)(
		"rejects original %s drift without claiming or replaying",
		async (drift) => {
			const work = await terminalWork();
			if (drift === "host")
				await client`update platform.conversations set host_session_ref='replacement-host' where id=${work.conversationId}`;
			if (drift === "turn")
				await client`update platform.outbox_items set payload=jsonb_set(payload,'{turnId}','"replacement-turn"') where id=${work.itemId}`;
			if (drift === "generation")
				await client`update platform.outbox_items set payload=jsonb_set(payload,'{sessionGeneration}','2') where id=${work.itemId}`;
			if (drift === "fence")
				await client`update platform.outbox_items set delivery_fence=0 where id=${work.itemId}`;
			const store = open();
			try {
				const result = await store.claim({
					schemaVersion: 1,
					itemId: work.itemId,
					workerId: "terminal-worker",
					leaseDurationMs: 30_000,
				});
				expect(result.outcome).toBe("stale");
				const [row] =
					await client`select status,lease_owner from platform.outbox_items where id=${work.itemId}`;
				expect(row).toEqual({ status: "retry_scheduled", lease_owner: null });
			} finally {
				await store.close();
			}
		},
	);
});

async function acceptPersonalTurn() {
	const agentId = "personal-dispatch";
	const serviceId = `runtime-dispatch-${fixture++}`;
	const actor = "actor-dispatch";
	const configured = await seedCapacityAgent(agentId);
	await client`insert into platform.agent_configuration_revisions(agent_id,revision,source_reference,created_at,configuration) values(${agentId},4,'personal',now(),${client.json(configured.verified.configuration)})`;
	await client`insert into platform.agent_owners values(${agentId},${actor},now())`;
	await client`insert into platform.external_services(id,revision,active) values(${serviceId},1,1)`;
	await client`insert into platform.external_service_versions(id,revision,url,credential,runtime_discovery)
		values(${serviceId},1,'https://example.invalid','{}',true)`;

	const external = new ExternalServiceStore(databaseUrl);
	const directory = {
		async resolveUser(userId: string) {
			return {
				schemaVersion: 1 as const,
				userId,
				accountStatus: "active" as const,
				organizationIds: [],
				authorizationRevision: "identity-dispatch",
			};
		},
	};
	const tx = new PostgresConversationExecutionTransactionV1({
		databaseUrl,
		userDirectory: directory,
	});
	const api = createConversationExecutionUseCaseV1({
		transaction: tx,
		authorization: {
			async authorize() {
				return {
					outcome: "allowed",
					authority: {
						schemaVersion: 1,
						actorId: actor,
						agentId,
						channelId: "web",
						authorizationRevision: "authorization-dispatch",
						supportsSupplementaryInstruction: false,
						taskBoundary: {
							schemaVersion: 1,
							principal: { kind: "user", id: actor },
							agentId,
							channelId: "web",
							identityRevision: "identity-dispatch",
							agentAuthorizationRevision: "authorization-dispatch",
							accessSources: [{ kind: "owner", userId: actor }],
						},
					},
				};
			},
		},
	});
	const pending = external.savePersonalBinding(
		agentId,
		{
			expectedRevision: 0,
			target: { serviceId, deviceRef: "device-a", runtimeRef: "runtime-a" },
		},
		{ actorId: actor, traceId: "personal-bind" },
		AbortSignal.timeout(10000),
	);
	await vi.waitFor(async () => {
		const [row] =
			await client`select 1 from platform.external_service_queries where instance_id=${serviceId} and action='targets'`;
		expect(row).toBeDefined();
	});
	const targets = {
		revision: 1,
		directory: {
			schemaVersion: 1,
			instanceId: serviceId,
			subjectId: actor,
			devices: [
				{
					ref: "device-a",
					displayName: "Mac",
					status: "online",
					runtimes: [
						{
							ref: "runtime-a",
							displayName: "Codex",
							status: "available",
							capabilities: ["execute"],
						},
					],
				},
			],
		},
	};
	await external.processQuery(async () => targets);
	expect((await pending).revision).toBe(1);
	const accepted = await api.createConversation({
		schemaVersion: 1,
		agentId,
		idempotencyKey: "personal-create",
		requestId: "personal-create",
		traceId: "personal",
	});
	if (accepted.outcome !== "accepted")
		throw new Error(`Personal create ${accepted.outcome}`);
	const conversationId = accepted.result.conversationId;
	const command = {
		schemaVersion: 1 as const,
		command: "message" as const,
		conversationId,
		text: "personal dispatch fixture",
		idempotencyKey: "personal-message",
		requestId: "personal-message",
		traceId: "personal",
	};
	const message = await api.accept(command);
	if (message.outcome !== "accepted")
		throw new Error(`Personal message ${message.outcome}`);
	const executionId = message.result.executionId;
	const work = { executionId, itemId: `conversation:turn:${executionId}` };
	expect(await api.accept(command)).toMatchObject({
		outcome: "replayed",
		result: message.result,
	});
	expect(
		await client`select 1 from platform.session_sandbox_allocations where conversation_id=${conversationId}`,
	).toHaveLength(0);
	await waitForAvailableItem(work.itemId);
	return {
		agentId,
		serviceId,
		actor,
		conversationId,
		work,
		external,
		tx,
		directory: targets.directory,
		stop: (key: string) =>
			api.stop({
				schemaVersion: 1,
				command: "stop",
				conversationId,
				targetExecutionId: work.executionId,
				idempotencyKey: key,
				requestId: key,
				traceId: "personal-stop",
			}),
	};
}

it("pins the accepted personal target and only reserves one submit across duplicate and reclaimed leases", async () => {
	const { agentId, serviceId, actor, work, external, tx } =
		await acceptPersonalTurn();
	const store = open();
	try {
		const [published] =
			await client`select registration,platform.current_personal_runtime(${agentId}) as admitted from platform.runtime_target_registrations where agent_id=${agentId} and source='personal'`;
		expect(published?.registration).toMatchObject({
			schemaVersion: 1,
			ownerId: actor,
			deviceRef: "device-a",
			runtimeRef: "runtime-a",
			serviceId,
		});
		expect(published?.admitted).toMatchObject({
			ownerId: actor,
			serviceId,
			serviceRevision: 1,
			deviceRef: "device-a",
			runtimeRef: "runtime-a",
		});
		const dispatchable = await store.findDispatchable({ limit: 5 });
		expect(dispatchable.some((item) => item.itemId === work.itemId)).toBe(true);
		const decision = await store.claim({
			schemaVersion: 1,
			itemId: work.itemId,
			workerId: "personal-first",
			leaseDurationMs: 30000,
		});
		if (decision.outcome !== "claimed")
			throw new Error(`Expected personal claim, got ${decision.outcome}`);
		const original = decision.claim;
		expect(original.sandbox).toBeUndefined();
		await expect(
			external.personalExecutionBinding(work.executionId),
		).resolves.toEqual({
			ownerId: actor,
			serviceId,
			bindingRevision: 1,
			serviceRevision: 1,
			deviceRef: "device-a",
			runtimeRef: "runtime-a",
		});
		const reserved = await Promise.all([
			external.reservePersonalRuntimeSubmit(original),
			external.reservePersonalRuntimeSubmit(original),
		]);
		expect(reserved.map((r) => r.firstSubmit).sort()).toEqual([false, true]);
		expect(
			await client`select status,personal_session_ref from platform.conversation_executions where execution_id=${work.executionId}`,
		).toMatchObject([{ status: "unknown", personal_session_ref: null }]);
		// The first POST's acknowledgement was lost. A replacement Worker may only query.
		await client`update platform.outbox_items set lease_expires_at=clock_timestamp()- interval '1 second' where id=${work.itemId}`;
		await client`insert into platform.external_service_versions(id,revision,url,credential,runtime_discovery)
			values(${serviceId},2,'https://new.example.invalid','{}',true)`;
		await client`update platform.external_services set revision=2, active=2 where id=${serviceId}`;
		const reclaimed = await store.claim({
			schemaVersion: 1,
			itemId: work.itemId,
			workerId: "personal-second",
			leaseDurationMs: 30000,
		});
		if (reclaimed.outcome !== "claimed")
			throw new Error(
				`Expected reclaimed personal execution, got ${reclaimed.outcome}`,
			);
		await expect(
			external.reservePersonalRuntimeSubmit(reclaimed.claim),
		).resolves.toEqual({
			firstSubmit: false,
			sessionRef: null,
			workspaceCwd: null,
		});
		await expect(
			external.recordPersonalRuntimeSession(original, {
				sessionRef: "stale",
				workspaceCwd: null,
			}),
		).rejects.toThrow(PersonalRuntimeForbidden);
		await external.recordPersonalRuntimeSession(reclaimed.claim, {
			sessionRef: "provider-session",
			workspaceCwd: null,
		});
		await external.recordPersonalRuntimeSession(reclaimed.claim, {
			sessionRef: "provider-session",
			workspaceCwd: "/workspace",
		});
		await expect(
			external.reservePersonalRuntimeSubmit(reclaimed.claim),
		).resolves.toMatchObject({
			firstSubmit: false,
			sessionRef: "provider-session",
			workspaceCwd: "/workspace",
		});
		await client`update platform.agent_personal_runtime_bindings set revision=2,owner_id=null,service_id=null,target=null where agent_id=${agentId}`;
		await expect(
			external.personalExecutionBinding(work.executionId),
		).rejects.toThrow(PersonalRuntimeForbidden);
		await expect(
			external.reservePersonalRuntimeSubmit(reclaimed.claim),
		).rejects.toThrow(PersonalRuntimeForbidden);
	} finally {
		await Promise.all([store.close(), external.close(), tx.close()]);
	}
});

it("replays one personal answer in the owner's original Conversation after losing the submit receipt", async () => {
	const { serviceId, actor, conversationId, work, external, tx, directory } =
		await acceptPersonalTurn();
	const store = open();
	const eventTx = new PostgresConversationEventTransactionV1({ databaseUrl });
	const events = createConversationEventUseCaseV1({ transaction: eventTx });
	const query = new PostgresConversationQueryV1({ databaseUrl });
	const context = {
		schemaVersion: 1,
		instanceId: serviceId,
		subjectId: actor,
		deviceRef: "device-a",
		runtimeRef: "runtime-a",
		conversationId,
		executionId: work.executionId,
	};
	const answer = '回复😀"\\\n\u0001'.repeat(100_000);
	expect(Buffer.byteLength(answer)).toBeGreaterThan(1_048_576);
	const request = vi.fn(async (path: string, _body?: unknown) => {
		switch (path) {
			case "/.well-known/agent-infra-adapter":
				return {
					schemaVersion: 1,
					instanceId: serviceId,
					capabilities: ["discovery", "execution"],
				};
			case "/v1/resources/query":
				return directory;
			case "/v1/executions":
				throw new Error("Lost response after supplier accepted the operation");
			case "/v1/executions/result":
				return {
					...context,
					sessionRef: "fixture-session",
					workspace: { status: "verified", cwd: "/fixture/workspace" },
					status: "completed",
					text: answer,
				};
			default:
				throw new Error("Unexpected supplier request");
		}
	});
	const runtimeHost = new FakeConversationRuntimeHostV1();
	const hostedAuthorization = vi.fn(() => {
		throw new Error("Unexpected hosted dispatch");
	});
	let loseDeltaReceipt = true;
	let firstDeltaTime = "";
	const dispatcher = createConversationDispatchUseCaseV1(
		{
			store,
			events,
			authorization: { authorize: hostedAuthorization },
			runtimeHost,
			personalRuntime: createPersonalRuntimeDispatch(
				external,
				async () => "allowed",
				async (_binding, _signal, use) => use(request),
				{
					async persist(command) {
						const saved = await events.persist(command);
						if (
							loseDeltaReceipt &&
							command.event.type === "text.delta" &&
							saved.outcome === "accepted"
						) {
							loseDeltaReceipt = false;
							firstDeltaTime = saved.event.occurredAt;
							throw new Error(
								"Lost persistence response after the first delta committed",
							);
						}
						return saved;
					},
				},
			),
		},
		{ retryDelayMs: 0, recoveryBudgetMs: 60_000 },
	);
	const dispatch = (workerId: string) =>
		dispatcher.dispatch({
			schemaVersion: 1,
			itemId: work.itemId,
			workerId,
		});
	try {
		expect(await dispatch("personal-first")).toMatchObject({
			outcome: "unknown",
			retryScheduled: true,
		});
		expect(await dispatchState(work)).toMatchObject({
			execution_status: "unknown",
		});
		await waitForAvailableItem(work.itemId);
		// Temporarily revoked grants cannot inspect the supplier's accepted operation.
		await client`insert into platform.platform_user_disables (user_id) values (${actor})`;
		const callsBeforeRevocation = request.mock.calls.length;
		expect(await dispatch("personal-revoked")).toMatchObject({
			outcome: "unknown",
		});
		expect(await dispatchState(work)).toMatchObject({
			execution_status: "unknown",
		});
		expect(request.mock.calls).toHaveLength(callsBeforeRevocation);
		await client`delete from platform.platform_user_disables where user_id=${actor}`;
		await waitForAvailableItem(work.itemId);
		// A queued execution can be much older than the first observed answer.
		await client`update platform.conversation_executions set created_at=clock_timestamp()-interval '1 day' where execution_id=${work.executionId}`;
		const answerObservedAfter = Date.now();
		expect(await dispatch("personal-resumed")).toMatchObject({
			outcome: "unknown",
		});
		expect(Date.parse(firstDeltaTime)).toBeGreaterThanOrEqual(
			answerObservedAfter,
		);
		await waitForAvailableItem(work.itemId);
		// A committed session receipt survives the acceptance timeout while reading results is forbidden.
		await client`update platform.conversation_executions set unknown_since=clock_timestamp()-interval '1 day' where execution_id=${work.executionId}`;
		await client`insert into platform.platform_user_disables (user_id) values (${actor})`;
		const callsBeforeTimeout = request.mock.calls.length;
		expect(await dispatch("personal-expired-revoked")).toMatchObject({
			outcome: "unknown",
			errorCode: "PERSONAL_RUNTIME_RESULT_UNKNOWN",
		});
		expect(request.mock.calls).toHaveLength(callsBeforeTimeout);
		await client`delete from platform.platform_user_disables where user_id=${actor}`;
		await waitForAvailableItem(work.itemId);
		const terminalObservedAfter = Date.now();
		vi.spyOn(store, "finish").mockResolvedValueOnce(false);
		expect(await dispatch("personal-after-chunk")).toMatchObject({
			outcome: "stale",
		});
		expect(await dispatchState(work)).toMatchObject({
			execution_status: "completed",
			status: "processing",
		});
		await client`update platform.outbox_items set lease_expires_at=clock_timestamp()- interval '1 second' where id=${work.itemId}`;
		await client`insert into platform.platform_user_disables (user_id) values (${actor})`;
		const bindingReads = vi.spyOn(external, "personalExecutionBinding");
		const callsBeforeClose = request.mock.calls.length;
		expect(await dispatch("personal-close-terminal")).toMatchObject({
			outcome: "accepted",
		});
		expect(bindingReads).not.toHaveBeenCalled();
		expect(request.mock.calls).toHaveLength(callsBeforeClose);
		expect(await dispatchState(work)).toMatchObject({
			execution_status: "completed",
			status: "succeeded",
		});
		await client`delete from platform.platform_user_disables where user_id=${actor}`;
		expect(await dispatch("personal-repeat")).toMatchObject({
			outcome: "already_completed",
		});
		expect(
			request.mock.calls.filter(([path]) => path.startsWith("/v1/executions")),
		).toEqual([
			["/v1/executions", { ...context, text: "personal dispatch fixture" }],
			["/v1/executions/result", context],
			["/v1/executions/result", { ...context, sessionRef: "fixture-session" }],
		]);
		expect(hostedAuthorization).not.toHaveBeenCalled();
		expect(runtimeHost.sideEffectCount()).toBe(0);
		const scope = { actorId: actor, channelId: "web" };
		const detail = await query.getExecution(
			scope,
			conversationId,
			work.executionId,
		);
		const replay = await query.replay(scope, conversationId, undefined);
		if (!detail || replay?.outcome !== "events")
			throw new Error("Expected durable Conversation result");
		expect(projectConversationExecutionV1(detail)).toMatchObject({
			status: "completed",
		});
		for (const contents of [detail.events, replay.events]) {
			const deltas = contents.filter((e) => e.eventType === "text.delta");
			expect(deltas.length).toBeGreaterThan(1);
			expect(deltas[0]?.occurredAt.toISOString()).toBe(firstDeltaTime);
			expect(
				deltas.map((e) => (e.eventPayload as { text: string }).text).join(""),
			).toBe(answer);
			const terminal = contents.find(
				(e) =>
					e.eventType === "execution.status" &&
					(e.eventPayload as { status: string }).status === "completed",
			);
			expect(terminal?.occurredAt.getTime()).toBeGreaterThanOrEqual(
				terminalObservedAfter,
			);
			expect(
				contents.filter((e) => e.eventType === "execution.detail"),
			).toMatchObject([
				{
					conversationId,
					executionId: work.executionId,
					eventPayload: { summary: "实际工作区 /fixture/workspace" },
				},
			]);
		}
		const other = { actorId: "other-user", channelId: "web" };
		expect(
			await query.getExecution(other, conversationId, work.executionId),
		).toBeUndefined();
		expect(
			await query.replay(other, conversationId, undefined),
		).toBeUndefined();
	} finally {
		await Promise.all([
			query.close(),
			eventTx.close(),
			store.close(),
			external.close(),
			tx.close(),
		]);
	}
});

it("reports an unsupported scoped stop on an admitted personal turn and preserves its original result path", async () => {
	const { work, external, tx, stop } = await acceptPersonalTurn();
	const store = open();
	try {
		const claimed = await store.claim({
			schemaVersion: 1,
			itemId: work.itemId,
			workerId: "personal-stop-test",
			leaseDurationMs: 30000,
		});
		if (claimed.outcome !== "claimed") throw Error("missing personal claim");
		await external.reservePersonalRuntimeSubmit(claimed.claim);
		await external.recordPersonalRuntimeSession(claimed.claim, {
			sessionRef: "supplier",
			workspaceCwd: "/original",
		});
		await expect(stop("stop-1")).resolves.toEqual({ outcome: "unsupported" });
		await expect(stop("stop-1")).resolves.toEqual({ outcome: "unsupported" });
		expect(
			await client`select status from platform.conversation_stops where execution_id=${work.executionId}`,
		).toHaveLength(0);
		expect(
			await client`select status,personal_session_ref from platform.conversation_executions where execution_id=${work.executionId}`,
		).toMatchObject([{ status: "unknown", personal_session_ref: "supplier" }]);
	} finally {
		await Promise.all([external.close(), tx.close(), store.close()]);
	}
});
