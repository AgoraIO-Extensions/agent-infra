import type {
	AgentManagementStateV1,
	SessionSandboxBindingV1,
	SessionSandboxObservationV1,
	SessionSandboxReconciliationClaimV1,
	SessionSandboxRuntimeStateV1,
	TaskUserDirectoryV1,
	WorkloadReconciliationStateV1,
} from "@agent-infra/platform-core";
import type {
	PostgresConversationDispatchStoreV1,
	SessionSandboxWorkerPolicyV1,
} from "@agent-infra/platform-store";
import { vi } from "vitest";

/** Exercise Store decisions for a Worker-produced snapshot with synthetic PostgreSQL rows. */
export async function ordinarySessionStoreFixture(input: {
	claim: SessionSandboxReconciliationClaimV1;
	observation: SessionSandboxObservationV1;
	workload: WorkloadReconciliationStateV1;
	management: AgentManagementStateV1;
	configurationRevision: number;
}) {
	const { claim, observation, workload, management, configurationRevision } =
		input;
	const { sandbox, policy } = claim;
	const runtimeRevision = policy.configurationRevision;
	const workloadState: unknown = JSON.parse(JSON.stringify(workload));
	const status = observation.status === "stopped" ? "stopped" : "ready";
	const allocation = {
		resource_fence: claim.resourceFence,
		desired_state: status === "ready" ? "running" : "stopped",
		status,
		resource_policy: policy,
		resource_observation: observation,
		observation_status: status,
		workspace_storage: "pvc",
	};
	const owner = {
		agent_id: sandbox.agentId,
		actor_id: sandbox.principal.id,
		principal_type: sandbox.principal.kind,
	};
	const authorizationRevision = "ordinary-authorization";
	const scope = { scope_type: "conversation", scope_id: sandbox.sessionId };
	const preparation = {
		deployment: claim.deployment,
		modelProjection: claim.modelProjection,
	};

	const transaction = Object.assign(
		async (parts: TemplateStringsArray) => {
			const sql = parts.join("?").trim().replace(/\s+/gu, " ");
			if (sql.startsWith("(status in") || sql.startsWith("select (status in"))
				return [{ eligible: true }];
			if (sql.startsWith("select s.resource_fence::text"))
				return [
					{
						...allocation,
						runtime_revision: runtimeRevision,
						workload_state: workloadState,
						workload_revision: management.workloadRevision,
						management_fence: management.fence,
						management_desired_state: management.desiredState,
					},
				];
			if (sql.startsWith("select payload->'deployment'"))
				return [
					{
						deployment: claim.deployment,
						model_projection: claim.modelProjection,
					},
				];
			if (sql.startsWith("select c.agent_id")) return [owner];
			if (sql.startsWith("select a.authorization_revision"))
				return [
					{
						authorization_revision: authorizationRevision,
						configuration_revision: configurationRevision,
						runtime_revision: runtimeRevision,
					},
				];
			if (sql.startsWith("select ? as management")) return [{ management }];
			if (sql.startsWith("select scope_type, scope_id from")) return [scope];
			if (sql.startsWith("select id, agent_id, actor_id"))
				return [
					{
						...owner,
						id: sandbox.sessionId,
						channel_id: sandbox.channelId,
						session_generation: sandbox.generation,
						authorization_revision: authorizationRevision,
						personal_runtime_target: null,
						host_session_ref: null,
						created_at: new Date(1),
					},
				];
			if (sql.startsWith("select a.sandbox_id"))
				return [
					{
						...owner,
						sandbox_id: sandbox.sandboxId,
						conversation_id: sandbox.sessionId,
						channel_id: sandbox.channelId,
						session_generation: sandbox.generation,
						resource_name: sandbox.resourceName,
						workspace_scope: sandbox.workspaceScope,
					},
				];
			if (sql.startsWith("select id, scope_type, scope_id, operation"))
				return [
					{
						...scope,
						operation: claim.operation,
						status: "pending",
						delivery_fence: 0,
						attempt_count: 0,
						payload: {
							...preparation,
							schemaVersion: 1,
							conversationId: sandbox.sessionId,
							sessionGeneration: sandbox.generation,
							lifecycle: claim.lifecycle,
						},
					},
				];
			if (
				sql.startsWith("select resource_fence, desired_state") ||
				sql.startsWith("select status, desired_state, resource_fence")
			)
				return [allocation];
			if (sql.startsWith("select state from platform.workload_reconciliations"))
				return [{ state: workloadState }];
			if (
				[
					"select set_config(",
					"lock table platform.platform_user_disables",
					"select id from platform.platform_applications",
					"select principal_id from platform.agent_principal_grants",
					"select id from platform.agent_applications",
					"select owner_id from platform.agent_owners",
					"select target_id from platform.agent_availability",
					"select 1 from platform.audit_events",
					"select details->'paseoStdioCandidate'",
					"select status from platform.conversation_executions",
					"select 1 from platform.conversation_generation_tombstones",
					"select user_id from platform.platform_user_disables",
					"select pg_advisory_xact_lock",
					"select configuration from platform.session_sandbox_budgets",
					"update platform.outbox_items",
					"update platform.session_sandbox_allocations",
					"for update",
				].some((prefix) => sql.startsWith(prefix))
			)
				return [];
			throw new Error(`Unexpected ordinary Session Store query: ${sql}`);
		},
		{ unsafe: (sql: string) => sql, json: (value: unknown) => value },
	);
	// Load the real Store internals in Vitest without exposing them as package APIs.
	const [{ readSessionSandboxRuntimeState }, { claimSandboxReconciliation }] =
		await Promise.all([
			vi.importActual<{
				readSessionSandboxRuntimeState: (
					tx: typeof transaction,
					sandbox: SessionSandboxBindingV1,
					policy: SessionSandboxWorkerPolicyV1,
					recover: boolean,
				) => Promise<SessionSandboxRuntimeStateV1 | null>;
			}>("../../../../packages/platform-store/src/session-sandbox.js"),
			vi.importActual<{
				claimSandboxReconciliation: (
					tx: typeof transaction,
					request: {
						itemId: string;
						workerId: string;
						leaseDurationMs: number;
						onWait: (reason: string) => void;
					},
					policy: SessionSandboxWorkerPolicyV1,
					userDirectory: TaskUserDirectoryV1,
				) => ReturnType<
					PostgresConversationDispatchStoreV1["claimSandboxReconciliation"]
				>;
			}>(
				"../../../../packages/platform-store/src/session-sandbox-reconciliation.js",
			),
		]);

	return {
		readRuntimeState: (recover: boolean) =>
			readSessionSandboxRuntimeState(transaction, sandbox, policy, recover),
		claimResume: (onWait: (reason: string) => void) =>
			claimSandboxReconciliation(
				transaction,
				{
					itemId: claim.itemId,
					workerId: claim.leaseOwner,
					leaseDurationMs: 5_000,
					onWait,
				},
				policy,
				{
					async resolveUser(userId) {
						return {
							schemaVersion: 1,
							userId,
							accountStatus: "active",
							organizationIds: [],
							authorizationRevision: "ordinary-user",
						};
					},
				},
			),
	};
}
