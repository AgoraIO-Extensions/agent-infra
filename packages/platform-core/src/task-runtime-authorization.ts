import type { AgentManagementStateV1 } from "./agent-management.js";
import {
	type ConversationDispatchClaimV1,
	type ConversationDispatchExecutionStatusV1,
	type ConversationMetadataRecoveryV1,
	ConversationRuntimeHostError,
} from "./conversation-dispatch.js";
import { isNativeTerminalControlDrain } from "./conversation-dispatch-runtime.js";
import type { ConversationGenerationIsolationV1 } from "./conversation-generation-isolation.js";
import type { SessionSandboxRuntimeStateV1 } from "./session-sandbox-reconciliation.js";
import {
	type CurrentTaskApiUseGrantV1,
	type CurrentTaskApplicationV1,
	type CurrentTaskUserV1,
	isTaskApiChannelV1,
	isTaskApplicationAuthorizationCurrentV1,
	isTaskAuthorizationCurrentV1,
	parseStoredTaskAuthorizationBoundaryV1,
	type TaskAuthorizationBoundaryV1,
	type TaskPrincipalV1,
	type TaskSystemControlReasonV1,
} from "./task-authorization.js";
import type { WorkloadReconciliationStateV1 } from "./workload-reconciliation.js";

export interface TaskRuntimeRecoveryStateV1 {
	/** Store-persisted managed target binding for already dispatched work. */
	readonly registeredRuntime?: {
		readonly hostPodUid: string;
		readonly sessionPodUid: string;
	};
	/** Production Store supplies this under the original claim lease; absence never permits routing. */
	readonly sandboxResource?: SessionSandboxRuntimeStateV1 | null;
	readonly metadataRecovery?: ConversationMetadataRecoveryV1;
	readonly generationIsolation?: ConversationGenerationIsolationV1;
	readonly hostSessionRef: string | null;
	readonly runtimeCursor: string | null;
	readonly originalOperationDigest: string;
	readonly executionStatus: ConversationDispatchExecutionStatusV1;
	readonly stopPending: boolean;
	/**
	 * 该执行最近一次签发的 stop/撤权控制记录用途。Host 已由它闩住，
	 * 终态续读与确认必须沿用同一记录（#2152）；只由 Store 在原认领租约内提供。
	 */
	readonly latchedControlReason?: Extract<
		TaskSystemControlReasonV1,
		"stop" | "authorization_revoked"
	>;
}

export interface TaskRuntimeAuthorizationRecordV1 {
	/** The pinned managed registration has been withdrawn or replaced. */
	readonly staleManagedRegistration?: true;
	readonly authorizationRecordId: string;
	readonly executionId: string;
	readonly boundary: TaskAuthorizationBoundaryV1;
	readonly revokedAt: Date | null;
	readonly agent: AgentManagementStateV1;
	/**
	 * Agent 当前配置修订行的 Runtime 修订（ADR-0028）。字段名沿用旧称；运行就绪、模型
	 * 固定值与 Web 渠道的 Workload 判定都与它比较，只改渠道不会让已受理任务失效。
	 */
	readonly configurationRevision: number;
	readonly workload: WorkloadReconciliationStateV1 | null;
}

export interface LegacyTaskControlRecoveryV1 {
	readonly migrationRecordId: string;
	readonly originalPrincipal: TaskPrincipalV1;
	readonly agentId: string;
	readonly conversationId: string;
	readonly executionId: string;
	readonly turnId: string;
	readonly channelId: string;
	readonly sessionGeneration: number;
	readonly hostSessionRef: string;
	readonly originalOperationDigest: string;
	readonly executionStatus: ConversationDispatchExecutionStatusV1;
	readonly runtimeCursor: string | null;
	readonly deliveryFence: number;
	readonly configurationRevision: number | null;
	readonly workload: WorkloadReconciliationStateV1 | null;
}

export type TaskRuntimeAuthorizationContextV1 = {
	readonly claim: ConversationDispatchClaimV1;
	readonly principal: TaskPrincipalV1;
} & (
	| { readonly kind: "business"; readonly authorizationRecordId: string }
	| { readonly kind: "legacy-control"; readonly migrationRecordId: string }
);
type Context = TaskRuntimeAuthorizationContextV1;
type Command =
	| "turn.submit"
	| "turn.supplement"
	| "native-capability.invoke"
	| "turn.stop"
	| "session.status"
	| "generation.cancel"
	| "browser.handoff"
	| "browser.side_effect"
	| "execution.renew"
	| "events.persist"
	| "events.ack";
type TaskRuntimeAuthorityV1 =
	| { readonly purpose: "business"; readonly authorizationRecordId: string }
	| {
			readonly purpose: "control";
			readonly controlRecordId: string;
			readonly reason: TaskSystemControlReasonV1;
	  };

interface Options {
	/** A channel denial enters the same durable revocation path as user access loss. */
	channelAuthorizationCurrent?(
		record: TaskRuntimeAuthorizationRecordV1,
		signal: AbortSignal,
	): Promise<boolean>;
	readonly workerId: string;
	readRuntimeState(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	): Promise<TaskRuntimeRecoveryStateV1 | null>;
	readAuthorization(
		executionId: string,
		signal: AbortSignal,
	): Promise<TaskRuntimeAuthorizationRecordV1 | null>;
	readLegacyRecovery?(
		executionId: string,
		signal: AbortSignal,
	): Promise<LegacyTaskControlRecoveryV1 | null>;
	resolveCurrentUser(
		userId: string,
		signal: AbortSignal,
	): Promise<CurrentTaskUserV1 | null>;
	resolveCurrentApplication?(
		applicationId: string,
		agentId: string,
		signal: AbortSignal,
	): Promise<CurrentTaskApplicationV1 | null>;
	resolveCurrentApiUseGrant?(
		principal: TaskPrincipalV1,
		agentId: string,
		signal: AbortSignal,
	): Promise<CurrentTaskApiUseGrantV1 | null>;
	recordControl(
		input: {
			readonly executionId: string;
			readonly authorizationRecordId: string;
			readonly reason: TaskSystemControlReasonV1;
			readonly workerId: string;
			readonly traceId: string;
			readonly requestId: string;
		},
		signal: AbortSignal,
	): Promise<{ readonly controlRecordId: string }>;
}

function unavailable(code = "AUTHORIZATION_UNAVAILABLE"): never {
	throw new ConversationRuntimeHostError(code, true);
}
function denied(code = "AUTHORIZATION_REVOKED"): never {
	throw new ConversationRuntimeHostError(code, true);
}

/** Platform Web channel policy over the Store's current, execution-bound configuration. */
export function isPlatformConversationChannelCurrentV1(
	record: Pick<
		TaskRuntimeAuthorizationRecordV1,
		"workload" | "configurationRevision"
	> & {
		readonly boundary: Pick<
			TaskRuntimeAuthorizationRecordV1["boundary"],
			"agentId" | "channelId"
		>;
	},
): boolean {
	if (record.boundary.channelId !== "web")
		unavailable("CHANNEL_AUTHORIZATION_UNAVAILABLE");
	const workload = record.workload;
	const configuration = workload?.candidate.configuration;
	if (
		!workload ||
		!configuration ||
		workload.agentId !== record.boundary.agentId ||
		configuration.agentId !== record.boundary.agentId ||
		configuration.revision !== record.configurationRevision ||
		workload.sourceConfigurationRevision !== record.configurationRevision
	)
		unavailable("CHANNEL_AUTHORIZATION_UNAVAILABLE");
	// Standard templates always expose the platform channel, including during reconciliation.
	if (configuration.source.kind === "standard") return true;
	if (configuration.source.kind !== "custom")
		unavailable("CHANNEL_AUTHORIZATION_UNAVAILABLE");
	if (configuration.source.interactionMode === "self-managed") return false;
	// A previously verified platform adapter keeps its channel during an upgrade.
	// Current business readiness remains enforced by current() and the Runtime resolver.
	if (
		workload.verified?.configuration.agentId !== record.boundary.agentId ||
		workload.verified.configuration.revision > configuration.revision ||
		workload.verified.configuration.source.kind !== "custom" ||
		workload.verified.configuration.source.interactionMode !==
			"platform-adapter" ||
		!workload.capabilities
	)
		unavailable("CHANNEL_AUTHORIZATION_UNAVAILABLE");
	return true;
}

/** Current user authority and durable system control share the original task boundary. */
export function createTaskRuntimeAuthorizationUseCaseV1(options: Options) {
	if (!options.workerId) throw new TypeError("Task Worker identity is invalid");
	async function stateFor(context: Context, signal: AbortSignal) {
		const state = await options.readRuntimeState(context.claim, signal);
		if (!state) unavailable("RUNTIME_FENCE_STALE");
		if (
			JSON.stringify(state.metadataRecovery) !==
			JSON.stringify(context.claim.metadataRecovery)
		)
			unavailable("RUNTIME_FENCE_STALE");
		if (!/^[A-Za-z0-9_-]{43}$/.test(state.originalOperationDigest))
			unavailable("RUNTIME_RECOVERY_PROVENANCE_UNAVAILABLE");
		return state;
	}
	async function readBusinessRecord(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	) {
		const record = await options.readAuthorization(claim.executionId, signal);
		if (!record) return null;
		let boundary: TaskAuthorizationBoundaryV1;
		try {
			boundary = parseStoredTaskAuthorizationBoundaryV1(record.boundary);
		} catch {
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		}
		if (
			record.executionId !== claim.executionId ||
			boundary.principal.id !== claim.actorId ||
			boundary.agentId !== claim.agentId ||
			boundary.channelId !== claim.channelId ||
			boundary.agentAuthorizationRevision !== claim.authorizationRevision
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		return { ...record, boundary };
	}
	async function recordFor(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	) {
		const record = await readBusinessRecord(claim, signal);
		if (!record) denied("TASK_AUTHORIZATION_PROVENANCE_UNAVAILABLE");
		return record;
	}
	async function legacyRecordFor(
		claim: ConversationDispatchClaimV1,
		state: TaskRuntimeRecoveryStateV1,
		signal: AbortSignal,
	) {
		if (!options.readLegacyRecovery)
			denied("TASK_AUTHORIZATION_PROVENANCE_UNAVAILABLE");
		const record = await options.readLegacyRecovery(claim.executionId, signal);
		if (!record) denied("TASK_AUTHORIZATION_PROVENANCE_UNAVAILABLE");
		if (
			!record.migrationRecordId ||
			record.originalPrincipal.kind !== "user" ||
			record.originalPrincipal.id !== claim.actorId
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		for (const key of [
			"agentId",
			"channelId",
			"conversationId",
			"executionId",
			"turnId",
			"sessionGeneration",
		] as const)
			if (record[key] !== claim[key])
				denied("TASK_AUTHORIZATION_BINDING_INVALID");
		if (
			record.hostSessionRef !== state.hostSessionRef ||
			record.originalOperationDigest !== state.originalOperationDigest ||
			record.deliveryFence !== claim.executionDeliveryFence
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		if (
			record.runtimeCursor !== state.runtimeCursor ||
			record.executionStatus !== state.executionStatus
		)
			unavailable("RUNTIME_FENCE_STALE");
		return record;
	}
	async function control(
		context: Context,
		reason: TaskSystemControlReasonV1,
		signal: AbortSignal,
	): Promise<TaskRuntimeAuthorityV1> {
		if (context.kind !== "business") denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		const record = await options.recordControl(
			{
				executionId: context.claim.executionId,
				authorizationRecordId: context.authorizationRecordId,
				reason,
				workerId: options.workerId,
				traceId: context.claim.traceId,
				requestId: context.claim.requestId,
			},
			signal,
		);
		if (!record.controlRecordId) unavailable();
		return {
			purpose: "control",
			controlRecordId: record.controlRecordId,
			reason,
		};
	}
	function isolationAuthority(
		context: Context,
		state: TaskRuntimeRecoveryStateV1,
	) {
		const isolation = state.generationIsolation;
		if (!isolation) return undefined;
		if (
			isolation.originalPrincipal.kind !== context.principal.kind ||
			isolation.originalPrincipal.id !== context.principal.id ||
			isolation.operationId !==
				`generation:${context.claim.conversationId}:${context.claim.sessionGeneration}` ||
			!isolation.controlRecordId
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		return {
			purpose: "control" as const,
			controlRecordId: isolation.controlRecordId,
			reason: "generation_isolation" as const,
		};
	}
	function terminalEventRecovery(
		claim: ConversationDispatchClaimV1,
		state: TaskRuntimeRecoveryStateV1,
	) {
		if (isNativeTerminalControlDrain(claim)) {
			if (
				state.hostSessionRef !== claim.hostSessionRef ||
				state.executionStatus !== claim.executionStatus
			)
				unavailable("RUNTIME_FENCE_STALE");
			return !state.generationIsolation;
		}
		return (
			(claim.operation === "conversation.turn.submit.v1" ||
				claim.operation === "conversation.turn.regenerate.v1") &&
			["completed", "failed", "cancelled"].includes(state.executionStatus) &&
			state.hostSessionRef !== null &&
			(!state.stopPending ||
				claim.metadataRecovery !== undefined ||
				claim.archiveRecovery !== undefined) &&
			!state.generationIsolation
		);
	}

	async function currentPrincipal(
		claim: ConversationDispatchClaimV1,
		record: Awaited<ReturnType<typeof recordFor>>,
		signal: AbortSignal,
	) {
		let application: CurrentTaskApplicationV1 | null = null;
		let user: CurrentTaskUserV1 | null = null;
		let useGrant: CurrentTaskApiUseGrantV1 | null = null;
		if (record.boundary.principal.kind === "application") {
			if (!options.resolveCurrentApplication) unavailable();
			application = await options.resolveCurrentApplication(
				record.boundary.principal.id,
				record.boundary.agentId,
				signal,
			);
		} else {
			user = await options.resolveCurrentUser(
				record.boundary.principal.id,
				signal,
			);
			if (
				isTaskApiChannelV1(
					record.boundary.channelId,
					record.boundary.principal,
				) ||
				record.boundary.channelId === "eval"
			) {
				if (!options.resolveCurrentApiUseGrant) unavailable();
				useGrant = await options.resolveCurrentApiUseGrant(
					record.boundary.principal,
					record.boundary.agentId,
					signal,
				);
			}
		}
		const latest = await recordFor(claim, signal);
		if (
			latest.authorizationRecordId !== record.authorizationRecordId ||
			latest.boundary.principal.kind !== record.boundary.principal.kind ||
			latest.boundary.principal.id !== record.boundary.principal.id
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		const revoked =
			latest.revokedAt ||
			(options.channelAuthorizationCurrent &&
				!(await options.channelAuthorizationCurrent(latest, signal))) ||
			!(latest.boundary.principal.kind === "application"
				? application &&
					isTaskApplicationAuthorizationCurrentV1({
						boundary: latest.boundary,
						application,
						agent: latest.agent,
					})
				: user &&
					isTaskAuthorizationCurrentV1({
						boundary: latest.boundary,
						user,
						useGrant,
						agent: latest.agent,
					}));
		return { latest, allowed: !revoked };
	}

	// External runtimes own their workload. Only a current user business authorization
	// may send or read their operation; a hosted recovery/control grant is insufficient.
	async function authorizePersonalRuntime(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	): Promise<"allowed" | "denied" | "unavailable"> {
		try {
			if (
				claim.leaseOwner !== options.workerId ||
				claim.principal?.kind !== "user"
			)
				return "denied";
			const record = await readBusinessRecord(claim, signal);
			if (
				!record ||
				record.revokedAt ||
				record.boundary.principal.kind !== "user"
			)
				return "denied";
			const { allowed, latest } = await currentPrincipal(claim, record, signal);
			return allowed &&
				latest.agent.status === "available" &&
				latest.agent.desiredState === "running"
				? "allowed"
				: "denied";
		} catch (error) {
			return error instanceof ConversationRuntimeHostError &&
				error.code.startsWith("TASK_AUTHORIZATION_")
				? "denied"
				: "unavailable";
		}
	}

	async function current(
		context: Context,
		state: TaskRuntimeRecoveryStateV1,
		command: Command,
		signal: AbortSignal,
	) {
		if (
			context.claim.metadataRecovery &&
			!["session.status", "events.persist", "events.ack"].includes(command)
		)
			denied("TASK_AUTHORIZATION_CONTROL_ONLY");
		if (context.kind === "legacy-control") {
			if (
				![
					"session.status",
					"turn.stop",
					"events.persist",
					"events.ack",
					...(state.generationIsolation ? ["generation.cancel"] : []),
				].includes(command)
			)
				denied("TASK_AUTHORIZATION_CONTROL_ONLY");
			const original = await legacyRecordFor(context.claim, state, signal);
			if (
				original.migrationRecordId !== context.migrationRecordId ||
				original.originalPrincipal.kind !== context.principal.kind ||
				original.originalPrincipal.id !== context.principal.id
			)
				denied("TASK_AUTHORIZATION_BINDING_INVALID");
			return {
				authority: isolationAuthority(context, state) ?? {
					purpose: "control" as const,
					controlRecordId: original.migrationRecordId,
					// The immutable migration record always denotes historical recovery.
					// turn.stop itself establishes the Host's durable stop latch.
					reason: "recovery" as const,
				},
				record: {
					agent: null,
					configurationRevision: original.configurationRevision,
					workload: original.workload,
				},
			};
		}
		const record = await recordFor(context.claim, signal);
		if (
			record.authorizationRecordId !== context.authorizationRecordId ||
			record.boundary.principal.kind !== context.principal.kind ||
			record.boundary.principal.id !== context.principal.id
		)
			denied("TASK_AUTHORIZATION_BINDING_INVALID");
		const isolation = isolationAuthority(context, state);
		if (isolation) return { authority: isolation, record };
		if (terminalEventRecovery(context.claim, state)) {
			if (!["session.status", "events.persist", "events.ack"].includes(command))
				denied("TASK_AUTHORIZATION_CONTROL_ONLY");
			// Host 已被 stop/撤权控制记录闩住时沿用该记录；另建 recovery 记录会在相同
			// fence 下被判为 control-fence-stale（HLD §8.1/§8.2，#2152）。
			const nativeDrain = isNativeTerminalControlDrain(context.claim);
			const reason =
				state.latchedControlReason ??
				(nativeDrain && record.revokedAt
					? "authorization_revoked"
					: nativeDrain && state.stopPending
						? "stop"
						: "recovery");
			return { authority: await control(context, reason, signal), record };
		}
		if (record.revokedAt)
			return {
				authority: await control(context, "authorization_revoked", signal),
				record,
			};
		const { latest, allowed } = await currentPrincipal(
			context.claim,
			record,
			signal,
		);
		if (!allowed)
			return {
				authority: await control(context, "authorization_revoked", signal),
				record: latest,
			};
		if (state.stopPending || command === "turn.stop")
			return {
				authority: await control(context, "stop", signal),
				record: latest,
			};
		if (
			latest.staleManagedRegistration &&
			["turn.submit", "turn.supplement", "native-capability.invoke"].includes(
				command,
			)
		)
			unavailable("RUNTIME_ROUTE_STALE");
		if (command === "browser.handoff" || command === "browser.side_effect") {
			if (state.latchedControlReason) denied("TASK_AUTHORIZATION_CONTROL_ONLY");
			return {
				authority: await control(context, "recovery", signal),
				record: latest,
			};
		}
		const workload = latest.workload;
		const nativeCapability =
			context.claim.operation === "conversation.native-capability.invoke.v1";
		if (
			latest.agent.status !== "available" ||
			latest.agent.desiredState !== "running" ||
			latest.agent.serviceAvailability !== "ready" ||
			!workload ||
			workload.agentId !== context.claim.agentId ||
			workload.phase !== "ready" ||
			!workload.identity ||
			!workload.verified ||
			workload.verifiedRevision === null ||
			workload.sourceConfigurationRevision !== latest.configurationRevision ||
			workload.verified.configuration.revision !==
				latest.configurationRevision ||
			(workload.verified.configuration.source.kind === "standard"
				? (!nativeCapability ||
						context.claim.modelConfigurationRevision !== null) &&
					context.claim.modelConfigurationRevision !==
						latest.configurationRevision
				: workload.verified.configuration.source.kind !== "custom" ||
					context.claim.modelConfigurationRevision !== null) ||
			workload.sourceLifecycleRevision !== latest.agent.workloadRevision ||
			!Number.isSafeInteger(latest.agent.fence) ||
			latest.agent.fence < 1 ||
			workload.fence !== latest.agent.fence
		) {
			if (["session.status", "events.persist", "events.ack"].includes(command))
				return {
					authority: await control(context, "recovery", signal),
					record: latest,
				};
			unavailable("RUNTIME_WORKLOAD_UNAVAILABLE");
		}
		return {
			authority: {
				purpose: "business" as const,
				authorizationRecordId: context.authorizationRecordId,
			},
			record: latest,
		};
	}

	async function authorizeClaim(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	): Promise<
		| { readonly outcome: "allowed"; readonly context: Context }
		| { readonly outcome: "denied" | "unavailable" }
	> {
		try {
			if (claim.leaseOwner !== options.workerId) return { outcome: "denied" };
			const record = await readBusinessRecord(claim, signal);
			let context: Context;
			if (record)
				context = {
					kind: "business",
					claim: structuredClone(claim),
					authorizationRecordId: record.authorizationRecordId,
					principal: { ...record.boundary.principal },
				};
			else {
				if (claim.operation === "conversation.turn.supplement.v1")
					return { outcome: "denied" };
				const state = await options.readRuntimeState(claim, signal);
				if (!state) unavailable("RUNTIME_FENCE_STALE");
				const original = await legacyRecordFor(claim, state, signal);
				if (original.executionStatus === "submitted")
					return { outcome: "unavailable" };
				context = {
					kind: "legacy-control",
					claim: structuredClone(claim),
					migrationRecordId: original.migrationRecordId,
					principal: { ...original.originalPrincipal },
				};
			}
			const state = await stateFor(context, signal);
			const { authority: result } = await current(
				context,
				state,
				claim.operation === "conversation.browser.handoff.v1"
					? "browser.handoff"
					: claim.operation === "conversation.native-capability.invoke.v1" &&
							!isNativeTerminalControlDrain(claim)
						? "native-capability.invoke"
						: claim.operation === "conversation.turn.stop.v1"
							? "turn.stop"
							: "session.status",
				signal,
			);
			if (
				claim.operation === "conversation.browser.handoff.v1" &&
				(result.purpose !== "control" || result.reason !== "recovery")
			)
				return { outcome: "denied" };
			if (
				context.kind === "business" &&
				!state.generationIsolation &&
				result.purpose === "control" &&
				!state.stopPending &&
				!terminalEventRecovery(claim, state) &&
				!["processing", "unknown"].includes(state.executionStatus) &&
				claim.operation !== "conversation.turn.stop.v1" &&
				claim.operation !== "conversation.browser.handoff.v1"
			)
				return {
					outcome: result.reason === "recovery" ? "unavailable" : "denied",
				};

			return { outcome: "allowed", context };
		} catch (error) {
			return {
				outcome:
					error instanceof ConversationRuntimeHostError &&
					error.code.startsWith("TASK_AUTHORIZATION_")
						? "denied"
						: "unavailable",
			};
		}
	}
	return {
		authorizeClaim,
		authorizePersonalRuntime,
		current,
		recordSystemControl: control,
		readRuntimeState: stateFor,
	};
}
