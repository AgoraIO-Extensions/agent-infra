import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
	type NativeMetadataObjectScopeV1,
	type RuntimeDriverCommandV1,
	RuntimeDriverCommandV1Schema,
	type RuntimeDriverCommandV2,
	RuntimeDriverCommandV2Schema,
	type RuntimeDriverSubmitTurnCommandV2,
	type RuntimeExecutionGrantClaimsV2,
	type RuntimeOperationResultV1,
	RuntimeOperationResultV1Schema,
	type RuntimeOperationResultV2,
	RuntimeOperationResultV2Schema,
	type RuntimeOriginalAdmissionReasonV1,
	type RuntimeOriginalAdmissionScopeV1,
	type RuntimePinnedExecutionKeyScopeV4,
	RuntimePinnedExecutionKeyScopeV4Schema,
	type RuntimePrincipalV1,
	type RuntimeRestoreExecutionKeyGrantClaimsV4,
	type RuntimeRestoreExecutionKeyRequestV4,
	type RuntimeStatusRequestV3,
	runtimeOperationDigestInputV4,
} from "@agent-infra/contracts/runtime";
import type {
	RuntimeExternalActionAuthorization,
	RuntimeOriginalEvidenceBinding,
} from "./driver.js";
import { DurableJsonFile } from "./durable-json.js";
import { RuntimeHostError } from "./errors.js";
import {
	applyRuntimeAuthority,
	assertBrowserControlAuthority,
	assertSessionAuthority,
	isBrowserControlGrant,
	isExecutionDeliveryFenceRegressed,
	type RuntimeExecutionAuthority,
	type RuntimeOriginalExecutionRef,
	type RuntimeSessionAuthority,
	runtimeAuthorizationDenied,
	validStoredAuthority,
	validStoredExecutionAuthority,
} from "./runtime-authorization.js";

const maximumAcknowledgedCursors = 256;

interface SessionBinding {
	principal?: RuntimePrincipalV1;
	channelId?: string;
	agentId: string;
	conversationId: string;
	sessionGeneration: number;
}

export interface StoredOperation {
	operationId: string;
	kind:
		| "submit-turn"
		| "native-command"
		| "supplement"
		| "stop"
		| "generation-cancel";
	executionId: string;
	turnId: string;
	scope: string;
	deliveryFence: number;
	requestDigest: string;
	requiredCheckpointSequence?: number;
	keyScopeV4?: RuntimePinnedExecutionKeyScopeV4;
	command: RuntimeDriverCommandV1 | RuntimeDriverCommandV2;
	state: "prepared" | "resolved";
	result?: RuntimeOperationResultV1 | RuntimeOperationResultV2;
}

export interface StoredSession extends SessionBinding {
	authority?: RuntimeSessionAuthority;
	executionAuthorities?: Record<string, RuntimeExecutionAuthority>;
	hostSessionRef: string;
	nativeSessionRef?: string;
	highestFences: Record<string, number>;
	operations: Record<string, StoredOperation>;
	generationBarrier?: {
		generation: number;
		tombstoneId: string;
		state: "active" | "confirmed";
	};
	recovery?: {
		status: "blocked";
		operationId: string;
		reason: "driver-unavailable";
	};
}

interface RuntimeStoreState {
	schemaVersion: 1;
	sessionBindings: Record<string, string>;
	sessions: Record<string, StoredSession>;
	quarantinedSessions: Record<string, unknown>;
	checkpointControlFences?: Record<string, number>;
}

type RuntimeStoreClock = number | (() => number);

interface PrepareOperation {
	authorization?: RuntimeExecutionGrantClaimsV2;
	now?: RuntimeStoreClock;
	requestedHostSessionRef?: string;
	binding: SessionBinding & { executionId: string; turnId: string };
	operationId: string;
	kind: StoredOperation["kind"];
	scope: string;
	deliveryFence: number;
	requestDigest: string;
	requiredCheckpointSequence?: number;
	keyScopeV4?: RuntimePinnedExecutionKeyScopeV4;
	executionDeliveryFence?: number;
	command: (
		nativeSessionRef?: string,
	) => RuntimeDriverCommandV1 | RuntimeDriverCommandV2;
}

type RecoverOperation = Omit<PrepareOperation, "command"> & {
	requestedHostSessionRef: string;
};

function storeCorrupted(): never {
	throw new RuntimeHostError(
		"RUNTIME_STORE_CORRUPTED",
		"Runtime session state is unavailable",
		503,
	);
}

/**
 * #3373：Host 核实 Driver 在原生提交点之前未提交本次 Turn 后持久化的可重试结果。
 * 只有 Host 能写入，Driver 操作记录不能携带它。
 */
export function isRuntimeTurnNotSubmittedResult(
	result: RuntimeOperationResultV1 | RuntimeOperationResultV2 | undefined,
) {
	return (
		result?.outcome === "rejected" &&
		result.code === "RUNTIME_TURN_NOT_SUBMITTED"
	);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function hasOnlyKeys(value: object, allowed: readonly string[]) {
	return Object.keys(value).every((key) => allowed.includes(key));
}

function sessionBindingKey(
	binding: Pick<SessionBinding, "agentId" | "conversationId">,
) {
	return JSON.stringify([binding.agentId, binding.conversationId]);
}

function checkpointControlKey(
	binding: SessionBinding & { executionId: string },
) {
	return JSON.stringify([
		binding.agentId,
		binding.conversationId,
		binding.sessionGeneration,
		binding.executionId,
	]);
}

function isSessionBindingKey(value: string) {
	try {
		const parsed = JSON.parse(value) as unknown;
		return (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			parsed.every((entry) => typeof entry === "string" && entry.length > 0) &&
			JSON.stringify(parsed) === value
		);
	} catch {
		return false;
	}
}

function assertRootState(value: RuntimeStoreState) {
	if (
		!isPlainRecord(value) ||
		!hasOnlyKeys(value, [
			"schemaVersion",
			"sessionBindings",
			"sessions",
			"quarantinedSessions",
			"checkpointControlFences",
		]) ||
		value.schemaVersion !== 1 ||
		(value.sessionBindings !== undefined &&
			!isPlainRecord(value.sessionBindings)) ||
		!isPlainRecord(value.sessions) ||
		(value.quarantinedSessions !== undefined &&
			!isPlainRecord(value.quarantinedSessions)) ||
		(value.checkpointControlFences !== undefined &&
			(!isPlainRecord(value.checkpointControlFences) ||
				Object.values(value.checkpointControlFences).some(
					(fence) => !Number.isSafeInteger(fence) || fence < 1,
				)))
	) {
		storeCorrupted();
	}
	value.sessionBindings ??= {};
	value.quarantinedSessions ??= {};
	if (
		Object.keys(value.sessions).some((hostSessionRef) =>
			Object.hasOwn(value.quarantinedSessions, hostSessionRef),
		)
	) {
		storeCorrupted();
	}
}

function assertBindingIndex(value: RuntimeStoreState) {
	const boundSessionRefs = new Set<string>();
	for (const [key, hostSessionRef] of Object.entries(value.sessionBindings)) {
		if (
			!isSessionBindingKey(key) ||
			!hostSessionRef ||
			boundSessionRefs.has(hostSessionRef) ||
			(!Object.hasOwn(value.sessions, hostSessionRef) &&
				!Object.hasOwn(value.quarantinedSessions, hostSessionRef))
		) {
			storeCorrupted();
		}
		boundSessionRefs.add(hostSessionRef);
	}
}

function assertSessionRecord(hostSessionRef: string, session: StoredSession) {
	if (
		!isPlainRecord(session) ||
		!hasOnlyKeys(session, [
			"authority",
			"executionAuthorities",
			"hostSessionRef",
			"agentId",
			"conversationId",
			"sessionGeneration",
			"nativeSessionRef",
			"highestFences",
			"operations",
			"generationBarrier",
			"recovery",
		]) ||
		session.hostSessionRef !== hostSessionRef ||
		(session.authority !== undefined &&
			!validStoredAuthority(session.authority)) ||
		(session.executionAuthorities !== undefined &&
			(!session.authority ||
				!isPlainRecord(session.executionAuthorities) ||
				Object.values(session.executionAuthorities).some(
					(entry) => !validStoredExecutionAuthority(entry),
				))) ||
		!session.agentId ||
		!session.conversationId ||
		!Number.isSafeInteger(session.sessionGeneration) ||
		session.sessionGeneration < 1 ||
		!isPlainRecord(session.highestFences) ||
		!isPlainRecord(session.operations) ||
		(session.nativeSessionRef !== undefined && !session.nativeSessionRef) ||
		Object.entries(session.highestFences).some(
			([scope, fence]) => !scope || !Number.isSafeInteger(fence) || fence < 1,
		) ||
		(session.generationBarrier !== undefined &&
			(!isPlainRecord(session.generationBarrier) ||
				!hasOnlyKeys(session.generationBarrier, [
					"generation",
					"tombstoneId",
					"state",
				]) ||
				session.generationBarrier.generation !== session.sessionGeneration ||
				!session.generationBarrier.tombstoneId ||
				!(["active", "confirmed"] as const).includes(
					session.generationBarrier.state,
				))) ||
		(session.recovery !== undefined &&
			(!isPlainRecord(session.recovery) ||
				!hasOnlyKeys(session.recovery, ["status", "operationId", "reason"]) ||
				session.recovery.status !== "blocked" ||
				!session.recovery.operationId ||
				session.recovery.reason !== "driver-unavailable"))
	) {
		storeCorrupted();
	}
	for (const [operationId, operation] of Object.entries(session.operations)) {
		if (!isPlainRecord(operation)) storeCorrupted();
		const expectedScope =
			operation.kind === "submit-turn" || operation.kind === "native-command"
				? `execution:${operation.executionId}`
				: operation.kind === "supplement"
					? `message:${operation.operationId}`
					: operation.kind === "stop"
						? `stop:${operation.operationId}`
						: operation.kind === "generation-cancel"
							? `generation:${session.sessionGeneration}`
							: undefined;
		if (
			!hasOnlyKeys(operation, [
				"operationId",
				"kind",
				"executionId",
				"turnId",
				"scope",
				"deliveryFence",
				"requestDigest",
				"requiredCheckpointSequence",
				"keyScopeV4",
				"command",
				"state",
				"result",
			]) ||
			operation.operationId !== operationId ||
			!operation.executionId ||
			!operation.turnId ||
			!operation.scope ||
			!operation.requestDigest ||
			(operation.requiredCheckpointSequence !== undefined &&
				(!Number.isSafeInteger(operation.requiredCheckpointSequence) ||
					operation.requiredCheckpointSequence < 1 ||
					(operation.kind !== "submit-turn" &&
						operation.kind !== "native-command"))) ||
			(operation.kind === "supplement" &&
				!isDeepStrictEqual(
					session.operations[operation.executionId]?.keyScopeV4,
					operation.keyScopeV4,
				)) ||
			(operation.keyScopeV4 !== undefined &&
				(!RuntimePinnedExecutionKeyScopeV4Schema.safeParse(operation.keyScopeV4)
					.success ||
					!session.authority ||
					operation.keyScopeV4.principal.kind !==
						session.authority.principal.kind ||
					operation.keyScopeV4.principal.id !==
						session.authority.principal.id ||
					operation.keyScopeV4.channelId !== session.authority.channelId ||
					(operation.kind !== "submit-turn" &&
						operation.kind !== "native-command" &&
						operation.kind !== "supplement") ||
					operation.keyScopeV4.agentId !== session.agentId ||
					operation.keyScopeV4.conversationId !== session.conversationId ||
					operation.keyScopeV4.executionId !== operation.executionId ||
					operation.keyScopeV4.turnId !== operation.turnId ||
					operation.keyScopeV4.sessionGeneration !==
						session.sessionGeneration)) ||
			!(
				operation.command.schemaVersion === 2
					? RuntimeDriverCommandV2Schema
					: RuntimeDriverCommandV1Schema
			).safeParse(operation.command).success ||
			operation.command.operationId !== operation.operationId ||
			operation.command.kind !== operation.kind ||
			operation.command.agentId !== session.agentId ||
			operation.command.conversationId !== session.conversationId ||
			operation.command.sessionGeneration !== session.sessionGeneration ||
			operation.command.executionId !== operation.executionId ||
			operation.command.turnId !== operation.turnId ||
			("nativeSessionRef" in operation.command &&
				session.nativeSessionRef !== undefined &&
				operation.command.nativeSessionRef !== session.nativeSessionRef) ||
			!expectedScope ||
			operation.scope !== expectedScope ||
			!Number.isSafeInteger(operation.deliveryFence) ||
			operation.deliveryFence < 1 ||
			(session.highestFences[operation.scope] ?? 0) < operation.deliveryFence ||
			(operation.state === "resolved"
				? !(
						operation.command.schemaVersion === 2
							? RuntimeOperationResultV2Schema
							: RuntimeOperationResultV1Schema
					).safeParse(operation.result).success
				: operation.state !== "prepared" || operation.result !== undefined)
		) {
			storeCorrupted();
		}
	}
	if (
		(session.generationBarrier !== undefined &&
			!session.operations[session.generationBarrier.tombstoneId]) ||
		(session.recovery !== undefined &&
			!session.operations[session.recovery.operationId])
	) {
		storeCorrupted();
	}
}

function assertStoreState(value: RuntimeStoreState) {
	assertRootState(value);
	assertBindingIndex(value);
	const conversationKeys = new Set<string>();
	for (const [hostSessionRef, session] of Object.entries(value.sessions)) {
		assertSessionRecord(hostSessionRef, session);
		const conversationKey = `${session.agentId}\u0000${session.conversationId}`;
		if (
			conversationKeys.has(conversationKey) ||
			value.sessionBindings[sessionBindingKey(session)] !== hostSessionRef
		) {
			storeCorrupted();
		}
		conversationKeys.add(conversationKey);
	}
}

function sessionFor(
	state: RuntimeStoreState,
	hostSessionRef: string,
	binding: SessionBinding,
	allowGenerationBarrier = false,
) {
	if (state.sessionBindings[sessionBindingKey(binding)] !== hostSessionRef) {
		throw new RuntimeHostError(
			"RUNTIME_SESSION_BINDING_MISMATCH",
			"Runtime session does not match this request",
			403,
		);
	}
	if (Object.hasOwn(state.quarantinedSessions, hostSessionRef)) {
		throw new RuntimeHostError(
			"RUNTIME_SESSION_QUARANTINED",
			"Runtime session state is quarantined",
			503,
		);
	}
	const session = state.sessions[hostSessionRef];
	if (!session) {
		throw new RuntimeHostError(
			"RUNTIME_SESSION_NOT_FOUND",
			"Runtime session was not found",
			404,
		);
	}
	if (
		session.agentId !== binding.agentId ||
		session.conversationId !== binding.conversationId ||
		session.sessionGeneration !== binding.sessionGeneration
	) {
		throw new RuntimeHostError(
			"RUNTIME_SESSION_BINDING_MISMATCH",
			"Runtime session does not match this request",
			403,
		);
	}
	if (session.authority || binding.principal)
		assertSessionAuthority(session.authority, binding);
	if (
		!allowGenerationBarrier &&
		session.generationBarrier?.generation === binding.sessionGeneration
	) {
		throw new RuntimeHostError(
			"RUNTIME_GENERATION_CANCELLED",
			"Runtime session generation is isolated",
			409,
		);
	}
	return session;
}

/** Event read/ACK authority checks, each with its own fixed reason (#1888). */
function assertEventAuthority(
	session: StoredSession,
	claims: RuntimeExecutionGrantClaimsV2,
	currentNow: number,
): RuntimeExecutionAuthority {
	const authority = session.executionAuthorities?.[claims.executionId];
	if (!authority) runtimeAuthorizationDenied("event-authority-missing");
	if (claims.purpose === "business" && authority.expiresAt <= currentNow)
		runtimeAuthorizationDenied("event-authority-expired");
	if (claims.expiresAt <= currentNow)
		runtimeAuthorizationDenied("event-grant-expired");
	if (
		authority.executionDeliveryFence !== claims.operation.executionDeliveryFence
	)
		runtimeAuthorizationDenied("event-authority-fence-mismatch");
	if (authority.workerId !== claims.workerId)
		runtimeAuthorizationDenied("event-authority-worker-mismatch");
	if (
		session.highestFences[`execution:${claims.executionId}`] !==
		claims.operation.executionDeliveryFence
	)
		runtimeAuthorizationDenied("event-execution-fence-mismatch");
	if (claims.purpose === "business") {
		if (authority.stopped) runtimeAuthorizationDenied("event-business-stopped");
		if (authority.control !== undefined)
			runtimeAuthorizationDenied(
				authority.control.reason === "recovery"
					? "event-business-recovery-latched"
					: "event-business-control-latched",
			);
		if (authority.authorizationRecordId !== claims.authorizationRecordId)
			runtimeAuthorizationDenied("event-authorization-record-mismatch");
	}
	if (
		claims.purpose === "control" &&
		(authority.control?.controlRecordId !== claims.controlRecordId ||
			authority.control.reason !== claims.reason)
	)
		runtimeAuthorizationDenied("event-control-record-mismatch");
	return authority;
}

function assertExecutionBinding(
	session: StoredSession,
	binding: { executionId: string; turnId: string },
) {
	const execution = session.operations[binding.executionId];
	if (
		(execution?.kind !== "submit-turn" &&
			execution?.kind !== "native-command") ||
		execution.executionId !== binding.executionId ||
		execution.turnId !== binding.turnId
	) {
		throw new RuntimeHostError(
			"RUNTIME_EXECUTION_BINDING_MISMATCH",
			"Runtime execution does not match this request",
			403,
		);
	}
}

export interface RuntimeOriginalAdmissionHostResultV1 {
	readonly decision: "admissible" | "denied" | "unproven";
	readonly reason?: RuntimeOriginalAdmissionReasonV1;
	readonly hostBarrier: "none" | "active" | "confirmed" | "unavailable";
	readonly hostExecutionFence: number | null;
}

/**
 * The original-call admission predicate (#4358 I3). External model and tool
 * actions throw on any denial; the read-only check reports the first failing
 * condition, in the same order, as a fixed reason.
 */
function originalExecutionAdmission(
	state: RuntimeStoreState,
	action: {
		nativeSessionRef?: string;
		executionId: string;
		runtimeOperationId: string;
	},
	now: number,
):
	| { admissible: true; session: StoredSession }
	| {
			admissible: false;
			reason: RuntimeOriginalAdmissionReasonV1;
			candidate?: StoredSession;
	  } {
	const candidates = Object.values(state.sessions).filter(
		(entry) =>
			(entry.operations[action.runtimeOperationId]?.kind === "submit-turn" ||
				entry.operations[action.runtimeOperationId]?.kind ===
					"native-command") &&
			entry.operations[action.runtimeOperationId]?.executionId ===
				action.executionId &&
			(action.nativeSessionRef === undefined ||
				entry.nativeSessionRef === action.nativeSessionRef),
	);
	if (candidates.length !== 1)
		return {
			admissible: false,
			reason:
				candidates.length === 0
					? "original_binding_unavailable"
					: "scope_mismatch",
		};
	const session = candidates[0];
	if (!session?.authority)
		return { admissible: false, reason: "original_binding_unavailable" };
	const denied = (reason: RuntimeOriginalAdmissionReasonV1) => ({
		admissible: false as const,
		reason,
		candidate: session,
	});
	if (session.generationBarrier) return denied("stale_generation");
	if (
		state.checkpointControlFences?.[
			checkpointControlKey({ ...session, executionId: action.executionId })
		] !== undefined
	)
		return denied("revoked");
	if (
		action.nativeSessionRef !== undefined &&
		session.nativeSessionRef !== action.nativeSessionRef
	)
		return denied("scope_mismatch");
	const authority = session.executionAuthorities?.[action.executionId];
	if (!authority?.authorizationRecordId)
		return denied("original_binding_unavailable");
	if (authority.stopped || authority.control !== undefined)
		return denied("revoked");
	if (authority.expiresAt <= now || authority.issuedAt > now)
		return denied("expired");
	if (
		authority.executionDeliveryFence !==
		session.highestFences[`execution:${action.executionId}`]
	)
		return denied("stale_fence");
	return { admissible: true, session };
}

function originalBindingUnknown(): never {
	throw new RuntimeHostError(
		"RUNTIME_ACCEPTANCE_UNKNOWN",
		"Runtime command acceptance could not be confirmed",
		503,
		true,
	);
}

export class FileRuntimeStore {
	private constructor(
		private readonly file: DurableJsonFile<RuntimeStoreState>,
	) {}

	/** No business binding, including quarantined or not-yet-committed work. */
	isBusinessStateEmpty(): boolean {
		if (!this.file.isQuiescent()) return false;
		const state = this.file.snapshot();
		return (
			Object.keys(state.sessionBindings).length === 0 &&
			Object.keys(state.sessions).length === 0 &&
			Object.keys(state.quarantinedSessions).length === 0
		);
	}

	static async open(path: string) {
		let file: DurableJsonFile<RuntimeStoreState>;
		try {
			file = await DurableJsonFile.open(path, {
				schemaVersion: 1,
				sessionBindings: {},
				sessions: {},
				quarantinedSessions: {},
			});
			await file.update((state) => {
				const hadBindingIndex = Object.hasOwn(state, "sessionBindings");
				assertRootState(state);
				if (!hadBindingIndex) {
					if (Object.keys(state.quarantinedSessions).length > 0) {
						storeCorrupted();
					}
					for (const [hostSessionRef, session] of Object.entries(
						state.sessions,
					)) {
						if (
							!isPlainRecord(session) ||
							typeof session.agentId !== "string" ||
							!session.agentId ||
							typeof session.conversationId !== "string" ||
							!session.conversationId
						) {
							storeCorrupted();
						}
						const key = sessionBindingKey({
							agentId: session.agentId,
							conversationId: session.conversationId,
						});
						if (state.sessionBindings[key]) storeCorrupted();
						state.sessionBindings[key] = hostSessionRef;
					}
				}
				assertBindingIndex(state);
				const invalidSessionRefs = new Set<string>();
				const sessionsByConversation = new Map<string, string[]>();
				for (const [hostSessionRef, session] of Object.entries(
					state.sessions,
				)) {
					try {
						assertSessionRecord(hostSessionRef, session);
						const key = `${session.agentId}\u0000${session.conversationId}`;
						if (
							state.sessionBindings[sessionBindingKey(session)] !==
							hostSessionRef
						) {
							invalidSessionRefs.add(hostSessionRef);
							continue;
						}
						const refs = sessionsByConversation.get(key) ?? [];
						refs.push(hostSessionRef);
						sessionsByConversation.set(key, refs);
					} catch {
						invalidSessionRefs.add(hostSessionRef);
					}
				}
				for (const refs of sessionsByConversation.values()) {
					if (refs.length > 1) {
						for (const hostSessionRef of refs) {
							invalidSessionRefs.add(hostSessionRef);
						}
					}
				}
				for (const hostSessionRef of invalidSessionRefs) {
					const session = state.sessions[hostSessionRef];
					if (session === undefined) storeCorrupted();
					state.quarantinedSessions[hostSessionRef] = session;
					delete state.sessions[hostSessionRef];
				}
				assertStoreState(state);
			});
		} catch (error) {
			if (error instanceof RuntimeHostError) throw error;
			storeCorrupted();
		}
		return new FileRuntimeStore(file);
	}

	async close() {
		await this.file.close();
	}

	sessionQueueKey(binding: SessionBinding) {
		return sessionBindingKey(binding);
	}

	readOriginalExecutionKeyScopeV4(
		binding: SessionBinding & { executionId: string },
	) {
		const state = this.file.read();
		assertStoreState(state);
		const hostSessionRef = state.sessionBindings[sessionBindingKey(binding)];
		if (!hostSessionRef) return null;
		const session = sessionFor(state, hostSessionRef, binding);
		const original = session.operations[binding.executionId];
		if (original?.kind !== "submit-turn" && original?.kind !== "native-command")
			return null;
		return {
			hostSessionRef,
			scope: original.keyScopeV4 ? structuredClone(original.keyScopeV4) : null,
			operation: structuredClone(original),
		};
	}

	readLatestAcceptedSubmitTurnV2(
		binding: SessionBinding & { executionId: string; turnId: string },
		hostSessionRef: string,
	): RuntimeDriverSubmitTurnCommandV2 | null {
		const state = this.file.read();
		assertStoreState(state);
		const session = sessionFor(state, hostSessionRef, binding);
		const candidates = Object.values(session.operations)
			.filter(
				(
					operation,
				): operation is StoredOperation & {
					command: RuntimeDriverSubmitTurnCommandV2;
				} =>
					operation.kind === "submit-turn" &&
					operation.command.schemaVersion === 2 &&
					operation.command.kind === "submit-turn" &&
					operation.state === "resolved" &&
					operation.result?.outcome === "accepted",
			)
			.sort((left, right) => right.deliveryFence - left.deliveryFence);
		return candidates[0]?.command
			? structuredClone(candidates[0].command)
			: null;
	}

	/** Existing-only recovery: no Session, operation, or business dispatch is created. */
	recoverAcceptedExecutionKeyV4(input: {
		readonly request: RuntimeRestoreExecutionKeyRequestV4;
		readonly claims: RuntimeRestoreExecutionKeyGrantClaimsV4;
		readonly now?: RuntimeStoreClock;
	}) {
		return this.file.update(
			(state) => {
				const recovered = this.checkAcceptedExecutionKeyV4(state, input, true);
				const session = state.sessions[recovered.hostSessionRef];
				if (!session?.executionAuthorities) runtimeAuthorizationDenied();
				const {
					mode: _mode,
					acceptedHostSessionRef: _ref,
					acceptedOperationDigest: _digest,
					executionSource: _source,
					relayKeyBinding: _key,
					...claims
				} = input.claims;
				applyRuntimeAuthority(
					session.executionAuthorities,
					{
						...claims,
						schemaVersion: 2,
						allowedCommands: [
							"capabilityId" in input.request.originalRequest
								? "native-capability.invoke"
								: "turn.submit",
						],
					},
					"prepare",
					typeof input.now === "function"
						? input.now()
						: (input.now ?? Date.now()),
				);
				const fence = input.claims.operation.executionDeliveryFence;
				session.highestFences[`execution:${claims.executionId}`] = fence;
				const operation = session.operations[claims.executionId];
				if (!operation) runtimeAuthorizationDenied();
				operation.deliveryFence = fence;
				return this.checkAcceptedExecutionKeyV4(state, input);
			},
			{ skipUnchanged: true },
		);
	}

	/** Last committed-state check, synchronous immediately before Key installation. */
	assertAcceptedExecutionKeyCurrentV4(input: {
		readonly request: RuntimeRestoreExecutionKeyRequestV4;
		readonly claims: RuntimeRestoreExecutionKeyGrantClaimsV4;
		readonly now?: RuntimeStoreClock;
	}) {
		return this.checkAcceptedExecutionKeyV4(this.file.read(), input);
	}

	private checkAcceptedExecutionKeyV4(
		state: RuntimeStoreState,
		input: {
			readonly request: RuntimeRestoreExecutionKeyRequestV4;
			readonly claims: RuntimeRestoreExecutionKeyGrantClaimsV4;
			readonly now?: RuntimeStoreClock;
		},
		allowTakeover = false,
	) {
		const now =
			typeof input.now === "function" ? input.now() : (input.now ?? Date.now());
		assertStoreState(state);
		const request = input.request.originalRequest;
		const claims = input.claims;
		const target = input.request.acceptedHostSessionRef;
		const indexed = state.sessionBindings[sessionBindingKey(request)];
		if (!indexed || indexed !== target) runtimeAuthorizationDenied();
		const session = sessionFor(state, target, request);
		const operation = session.operations[request.executionId];
		const authority = session.executionAuthorities?.[request.executionId];
		const scope = RuntimePinnedExecutionKeyScopeV4Schema.safeParse(
			operation?.keyScopeV4,
		);
		const expectedScope = {
			principal: request.principal,
			executionSource: request.executionSource,
			channelId: request.channelId,
			agentId: request.agentId,
			conversationId: request.conversationId,
			executionId: request.executionId,
			turnId: request.turnId,
			sessionGeneration: request.sessionGeneration,
			hostSessionRef: request.hostSessionRef,
			keyBinding: request.keyBinding,
		};
		const executionFence =
			session.highestFences[`execution:${request.executionId}`];
		const operationDigest = requestDigest(
			runtimeOperationDigestInputV4(request),
		);
		if (request.hostSessionRef !== null && request.hostSessionRef !== target)
			runtimeAuthorizationDenied();
		if (
			!Number.isSafeInteger(now) ||
			claims.issuedAt > now ||
			claims.expiresAt <= now ||
			session.recovery ||
			!session.nativeSessionRef ||
			!operation ||
			operation.kind !== "submit-turn" ||
			operation.operationId !== request.operation.id ||
			operation.turnId !== request.turnId ||
			operation.state !== "resolved" ||
			operation.result?.outcome !== "accepted" ||
			operation.result.status !== "running" ||
			operation.requestDigest !== operationDigest ||
			operation.requestDigest !== claims.acceptedOperationDigest ||
			!scope.success ||
			!isDeepStrictEqual(scope.data, expectedScope) ||
			!authority ||
			authority.workerId !== claims.workerId ||
			authority.authorizationRecordId !== claims.authorizationRecordId ||
			authority.stopped ||
			authority.control !== undefined ||
			authority.executionDeliveryFence !== executionFence ||
			executionFence === undefined ||
			claims.operation.executionDeliveryFence < executionFence ||
			claims.issuedAt < authority.issuedAt ||
			(!allowTakeover &&
				(claims.operation.executionDeliveryFence !== executionFence ||
					authority.expiresAt <= now ||
					authority.issuedAt > now))
		)
			runtimeAuthorizationDenied();
		return {
			hostSessionRef: target,
			nativeSessionRef: session.nativeSessionRef,
			scope: structuredClone(scope.data),
			operation: structuredClone(operation),
		};
	}

	/**
	 * Read the accepted original binding after Host control Grant verification.
	 * This does not install authority or confirm the current native Turn status.
	 */
	readAcceptedOriginalBindingV4(
		request: RuntimeStatusRequestV3,
		claims: RuntimeExecutionGrantClaimsV2,
	): string {
		let state: RuntimeStoreState;
		try {
			state = this.file.read();
			assertStoreState(state);
		} catch {
			originalBindingUnknown();
		}
		const indexedHostSessionRef =
			state.sessionBindings[sessionBindingKey(request)];
		if (
			!indexedHostSessionRef ||
			(request.hostSessionRef !== null &&
				request.hostSessionRef !== indexedHostSessionRef) ||
			claims.purpose !== "control" ||
			claims.allowedCommands.length !== 1 ||
			claims.allowedCommands[0] !== "session.status" ||
			!isDeepStrictEqual(claims.principal, request.principal) ||
			claims.channelId !== request.channelId ||
			claims.agentId !== request.agentId ||
			claims.conversationId !== request.conversationId ||
			claims.executionId !== request.executionId ||
			claims.turnId !== request.turnId ||
			claims.sessionGeneration !== request.sessionGeneration ||
			claims.traceId !== request.traceId ||
			claims.hostSessionRef !== request.hostSessionRef ||
			!isDeepStrictEqual(claims.operation, request.operation) ||
			request.operation.kind !== "execution" ||
			request.operation.id !== request.executionId ||
			request.operation.deliveryFence !==
				request.operation.executionDeliveryFence
		)
			originalBindingUnknown();
		let session: StoredSession;
		try {
			session = sessionFor(state, indexedHostSessionRef, request);
		} catch (error) {
			if (
				error instanceof RuntimeHostError &&
				[
					"RUNTIME_GRANT_INVALID",
					"RUNTIME_GENERATION_CANCELLED",
					"RUNTIME_SESSION_BINDING_MISMATCH",
					"RUNTIME_SESSION_NOT_FOUND",
					"RUNTIME_SESSION_QUARANTINED",
				].includes(error.code)
			)
				originalBindingUnknown();
			throw error;
		}
		const operation = session.operations[request.executionId];
		const authority = session.executionAuthorities?.[request.executionId];
		const currentFence =
			session.highestFences[`execution:${request.executionId}`];
		const scope = RuntimePinnedExecutionKeyScopeV4Schema.safeParse(
			operation?.keyScopeV4,
		);
		if (!scope.success) originalBindingUnknown();
		const pinned = scope.data;
		const personal =
			pinned.executionSource === "web" ||
			pinned.executionSource === "wecom" ||
			(pinned.executionSource === "platform-api" &&
				pinned.principal.kind === "user" &&
				(pinned.channelId === "api" || pinned.channelId === "api:user"));
		const expectedPurpose = personal ? "personal" : "agent-default";
		const legacyApiUserDefault =
			pinned.executionSource === "platform-api" &&
			pinned.principal.kind === "user" &&
			pinned.keyBinding.purpose === "agent-default" &&
			pinned.keyBinding.subjectId === pinned.agentId;
		const expectedSubject =
			expectedPurpose === "personal"
				? pinned.principal.kind === "user"
					? pinned.principal.id
					: null
				: pinned.agentId;
		if (
			typeof session.nativeSessionRef !== "string" ||
			!session.nativeSessionRef ||
			!authority ||
			authority.workerId !== claims.workerId ||
			!operation ||
			(operation.kind !== "submit-turn" &&
				operation.kind !== "native-command") ||
			operation.turnId !== request.turnId ||
			operation.requestDigest !== request.originalOperationDigest ||
			operation.state !== "resolved" ||
			operation.result?.outcome !== "accepted" ||
			pinned.principal.kind !== request.principal.kind ||
			pinned.principal.id !== request.principal.id ||
			pinned.channelId !== request.channelId ||
			pinned.agentId !== request.agentId ||
			pinned.conversationId !== request.conversationId ||
			pinned.executionId !== request.executionId ||
			pinned.turnId !== request.turnId ||
			pinned.sessionGeneration !== request.sessionGeneration ||
			(pinned.hostSessionRef !== null &&
				pinned.hostSessionRef !== indexedHostSessionRef) ||
			(!legacyApiUserDefault &&
				pinned.keyBinding.purpose !== expectedPurpose) ||
			(!legacyApiUserDefault &&
				(expectedSubject === null ||
					pinned.keyBinding.subjectId !== expectedSubject)) ||
			currentFence === undefined ||
			request.operation.executionDeliveryFence < currentFence ||
			request.operation.executionDeliveryFence <
				authority.executionDeliveryFence ||
			(authority.control !== undefined &&
				(authority.control.controlRecordId !== claims.controlRecordId ||
					authority.control.reason !== claims.reason))
		)
			originalBindingUnknown();
		return indexedHostSessionRef;
	}

	nativeSessionRef(hostSessionRef: string) {
		const state = this.file.read();
		assertStoreState(state);
		return (state.sessions[hostSessionRef] ?? storeCorrupted())
			.nativeSessionRef;
	}

	/**
	 * Resolve the native Session for one already accepted original Execution.
	 *
	 * Match the complete persisted identity and accepted operation to the opaque
	 * Host reference. Current read authorization belongs to the metadata context.
	 */
	async resolveNativeSessionRefForOriginalExecution(
		reference: RuntimeOriginalExecutionRef &
			Pick<NativeMetadataObjectScopeV1, "principal" | "channelId">,
		hostSessionRef: string,
	) {
		if (typeof hostSessionRef !== "string" || !hostSessionRef)
			runtimeAuthorizationDenied();
		const state = await this.file.readCommitted();
		assertStoreState(state);
		// Metadata uses its own proof/current policy. Original business/control
		// leases cannot authorize or prevent this immutable binding lookup.
		const candidates = Object.values(state.sessions).filter((session) => {
			const operation = session.operations[reference.executionId];
			return (
				session.agentId === reference.agentId &&
				session.conversationId === reference.conversationId &&
				session.sessionGeneration === reference.sessionGeneration &&
				isDeepStrictEqual(session.authority?.principal, reference.principal) &&
				session.authority?.channelId === reference.channelId &&
				(operation?.kind === "submit-turn" ||
					operation?.kind === "native-command") &&
				operation.executionId === reference.executionId &&
				operation.state === "resolved" &&
				operation.result?.outcome === "accepted"
			);
		});
		if (candidates.length !== 1) runtimeAuthorizationDenied();
		const session = candidates[0];
		if (
			session?.hostSessionRef !== hostSessionRef ||
			typeof session.nativeSessionRef !== "string" ||
			!session.nativeSessionRef ||
			(reference.nativeSessionRef !== undefined &&
				reference.nativeSessionRef !== session.nativeSessionRef)
		)
			runtimeAuthorizationDenied();
		return session.nativeSessionRef;
	}

	prepareOperation(input: PrepareOperation) {
		const keyScopeV4 = input.keyScopeV4
			? RuntimePinnedExecutionKeyScopeV4Schema.parse(input.keyScopeV4)
			: undefined;
		return this.file.update((state) => {
			const now =
				typeof input.now === "function"
					? input.now()
					: (input.now ?? Date.now());
			assertStoreState(state);
			if (
				(input.kind === "submit-turn" ||
					input.kind === "native-command" ||
					input.kind === "supplement") &&
				state.checkpointControlFences?.[checkpointControlKey(input.binding)] !==
					undefined
			)
				runtimeAuthorizationDenied("prepare-checkpoint-control-latched");
			if (keyScopeV4) {
				if (
					input.kind !== "submit-turn" &&
					input.kind !== "native-command" &&
					input.kind !== "supplement"
				)
					runtimeAuthorizationDenied();
				assertSessionAuthority(input.authorization, keyScopeV4);
				if (
					keyScopeV4.agentId !== input.binding.agentId ||
					keyScopeV4.conversationId !== input.binding.conversationId ||
					keyScopeV4.executionId !== input.binding.executionId ||
					keyScopeV4.turnId !== input.binding.turnId ||
					keyScopeV4.sessionGeneration !== input.binding.sessionGeneration
				)
					runtimeAuthorizationDenied();
			}
			const indexedHostSessionRef =
				state.sessionBindings[sessionBindingKey(input.binding)];
			const hostSessionRef =
				input.requestedHostSessionRef ?? indexedHostSessionRef;
			let session: StoredSession;
			if (hostSessionRef) {
				session = sessionFor(
					state,
					hostSessionRef,
					input.binding,
					input.kind === "generation-cancel",
				);
			} else {
				if (input.kind !== "submit-turn") {
					throw new RuntimeHostError(
						"RUNTIME_SESSION_REQUIRED",
						"Runtime session is required",
						400,
					);
				}
				const newHostSessionRef = randomUUID();
				session = {
					hostSessionRef: newHostSessionRef,
					agentId: input.binding.agentId,
					conversationId: input.binding.conversationId,
					sessionGeneration: input.binding.sessionGeneration,
					...(input.authorization
						? {
								authority: {
									principal: input.authorization.principal,
									channelId: input.authorization.channelId,
								},
								executionAuthorities: {},
							}
						: {}),
					highestFences: {},
					operations: {},
				};
				state.sessions[newHostSessionRef] = session;
				state.sessionBindings[sessionBindingKey(input.binding)] =
					newHostSessionRef;
			}
			if (input.kind !== "submit-turn" && input.kind !== "native-command") {
				assertExecutionBinding(session, input.binding);
			}
			if (
				session.recovery?.status === "blocked" &&
				["submit-turn", "native-command", "supplement"].includes(input.kind)
			) {
				throw new RuntimeHostError(
					"RUNTIME_SESSION_RECOVERY_BLOCKED",
					"Runtime session recovery has not converged",
					503,
				);
			}

			if (input.executionDeliveryFence !== undefined) {
				const executionFence =
					session.highestFences[`execution:${input.binding.executionId}`];
				if (executionFence !== input.executionDeliveryFence) {
					throw new RuntimeHostError(
						"RUNTIME_FENCE_STALE",
						"Runtime delivery fence is stale",
						409,
					);
				}
			}

			const operation = session.operations[input.operationId];
			// #3373：已持久的未提交结果只对相同 fence 的重放返回原结果。携带更高 fence 的同一
			// 操作（相同种类、请求摘要与 Key 范围）重新进入已准备状态，按新请求的授权与 fence
			// 走完整的执行前核实；其他差异仍按冲突或重放处理。
			const rearmUnsubmittedTurn =
				operation?.state === "resolved" &&
				operation.kind === "submit-turn" &&
				input.kind === "submit-turn" &&
				isRuntimeTurnNotSubmittedResult(operation.result) &&
				operation.requestDigest === input.requestDigest &&
				isDeepStrictEqual(operation.keyScopeV4, keyScopeV4) &&
				input.deliveryFence > operation.deliveryFence &&
				input.deliveryFence > (session.highestFences[input.scope] ?? 0);
			if (
				input.kind === "supplement" &&
				!isDeepStrictEqual(
					session.operations[input.binding.executionId]?.keyScopeV4,
					keyScopeV4,
				)
			)
				runtimeAuthorizationDenied();
			if (input.authorization) {
				assertSessionAuthority(session.authority, input.binding);
				const resolvedReplay =
					operation?.state === "resolved" &&
					operation.requestDigest === input.requestDigest &&
					!rearmUnsubmittedTurn;
				// A retry of an already-resolved operation only reads its durable
				// receipt. Recovery query authority must not turn that read into a
				// fresh business authorization decision.
				if (!resolvedReplay) {
					session.executionAuthorities ??= {};
					applyRuntimeAuthority(
						session.executionAuthorities,
						input.authorization,
						"prepare",
						now,
					);
				}
			}
			if (operation) {
				if (
					operation.requestDigest !== input.requestDigest ||
					operation.kind !== input.kind ||
					(operation.requiredCheckpointSequence !==
						input.requiredCheckpointSequence &&
						!(
							rearmUnsubmittedTurn &&
							operation.requiredCheckpointSequence !== undefined &&
							input.requiredCheckpointSequence !== undefined &&
							input.requiredCheckpointSequence >
								operation.requiredCheckpointSequence
						)) ||
					!isDeepStrictEqual(operation.keyScopeV4, keyScopeV4)
				) {
					throw new RuntimeHostError(
						"RUNTIME_OPERATION_CONFLICT",
						"Runtime operation was retried with different content",
						409,
					);
				}
				if (
					(input.kind === "submit-turn" || input.kind === "native-command") &&
					keyScopeV4 &&
					input.authorization &&
					input.authorization.purpose === "business" &&
					operation.state === "resolved" &&
					operation.result?.outcome === "accepted" &&
					["running", "unknown"].includes(operation.result.status)
				) {
					const authorities = session.executionAuthorities;
					const authority = authorities?.[input.binding.executionId];
					if (
						!authorities ||
						!authority ||
						authority.stopped ||
						authority.control ||
						authority.workerId !== input.authorization.workerId ||
						authority.authorizationRecordId !==
							input.authorization.authorizationRecordId ||
						input.authorization.operation.kind !== "execution" ||
						input.authorization.operation.id !== input.binding.executionId ||
						input.authorization.operation.executionDeliveryFence <
							authority.executionDeliveryFence ||
						input.authorization.issuedAt < authority.issuedAt
					)
						runtimeAuthorizationDenied();
					applyRuntimeAuthority(
						authorities,
						input.authorization,
						"prepare",
						now,
					);
				}
				if (input.deliveryFence > operation.deliveryFence) {
					operation.deliveryFence = input.deliveryFence;
					session.highestFences[input.scope] = input.deliveryFence;
				}
				if (rearmUnsubmittedTurn) {
					if (input.requiredCheckpointSequence !== undefined)
						operation.requiredCheckpointSequence =
							input.requiredCheckpointSequence;
					operation.state = "prepared";
					delete operation.result;
				}
				return {
					created: false,
					session: structuredClone(session),
					operation: structuredClone(operation),
				};
			}

			const highestFence = session.highestFences[input.scope] ?? 0;
			if (input.deliveryFence <= highestFence) {
				throw new RuntimeHostError(
					"RUNTIME_FENCE_STALE",
					"Runtime delivery fence is stale",
					409,
				);
			}
			const prepared: StoredOperation = {
				operationId: input.operationId,
				kind: input.kind,
				executionId: input.binding.executionId,
				turnId: input.binding.turnId,
				scope: input.scope,
				deliveryFence: input.deliveryFence,
				requestDigest: input.requestDigest,
				...(input.requiredCheckpointSequence && {
					requiredCheckpointSequence: input.requiredCheckpointSequence,
				}),
				...(keyScopeV4 ? { keyScopeV4 } : {}),
				command: input.command(session.nativeSessionRef),
				state: "prepared",
			};
			session.highestFences[input.scope] = input.deliveryFence;
			session.operations[input.operationId] = prepared;
			return {
				created: true,
				session: structuredClone(session),
				operation: structuredClone(prepared),
			};
		});
	}

	listRecoverableOperations() {
		const state = this.file.read();
		assertStoreState(state);
		return Object.values(state.sessions).flatMap((session) =>
			Object.values(session.operations)
				.filter((operation) => {
					// Once isolation starts, recover only its control operation. A confirmed
					// barrier preserves history without reviving any retired generation work.
					if (session.generationBarrier) {
						return (
							session.generationBarrier.state === "active" &&
							session.generationBarrier.tombstoneId === operation.operationId
						);
					}
					return (
						operation.state === "prepared" ||
						(session.recovery?.status === "blocked" &&
							session.recovery.operationId === operation.operationId) ||
						(operation.result?.outcome === "accepted" &&
							["running", "unknown"].includes(operation.result.status))
					);
				})
				.map((operation) => ({
					session: structuredClone(session),
					operation: structuredClone(operation),
				})),
		);
	}

	quarantineSession(hostSessionRef: string) {
		return this.file.update((state) => {
			assertStoreState(state);
			const session = state.sessions[hostSessionRef];
			if (!session) return;
			state.quarantinedSessions[hostSessionRef] = session;
			delete state.sessions[hostSessionRef];
		});
	}

	markRecoveryBlocked(hostSessionRef: string, operationId: string) {
		return this.file.update((state) => {
			assertStoreState(state);
			const session = state.sessions[hostSessionRef];
			if (!session) return;
			session.recovery = {
				status: "blocked",
				operationId,
				reason: "driver-unavailable",
			};
		});
	}

	clearRecoveryBlocked(hostSessionRef: string) {
		return this.file.update((state) => {
			assertStoreState(state);
			const session = state.sessions[hostSessionRef];
			if (session) delete session.recovery;
		});
	}

	resolveOperation(
		hostSessionRef: string,
		operationId: string,
		result: RuntimeOperationResultV1 | RuntimeOperationResultV2,
		nativeSessionRef?: string,
	) {
		// Each event page re-resolves a running Turn; an unchanged result is
		// already durable and is not rewritten (#1637).
		return this.file.update(
			(state) => {
				const session = state.sessions[hostSessionRef] ?? storeCorrupted();
				const operation = session.operations[operationId] ?? storeCorrupted();
				if (
					nativeSessionRef &&
					session.nativeSessionRef &&
					nativeSessionRef !== session.nativeSessionRef
				) {
					throw new RuntimeHostError(
						"RUNTIME_DRIVER_INVALID",
						"Runtime Driver response is invalid",
						503,
						true,
					);
				}
				operation.state = "resolved";
				// A lookup may lose sight of a V6 command after the Driver acknowledged it.
				// Keep the receipt across retries and restarts. The caller still reports its current observation.
				const keepNativeReceipt =
					result.outcome === "unknown" &&
					operation.command.kind === "native-command" &&
					operation.command.schemaVersion === 2 &&
					operation.result?.outcome === "accepted";
				if (!keepNativeReceipt) operation.result = result;
				if (nativeSessionRef) session.nativeSessionRef = nativeSessionRef;
				return {
					session: structuredClone(session),
					operation: structuredClone(operation),
				};
			},
			{ skipUnchanged: true },
		);
	}

	getSessionForQuery(
		hostSessionRef: string,
		binding: SessionBinding & { executionId: string; turnId: string },
		deliveryFence: number,
		allowUnboundExecution = false,
	) {
		const state = this.file.read();
		assertStoreState(state);
		const session = sessionFor(state, hostSessionRef, binding);
		if (
			!allowUnboundExecution ||
			session.operations[binding.executionId] !== undefined
		)
			assertExecutionBinding(session, binding);
		const currentFence =
			session.highestFences[`execution:${binding.executionId}`];
		if (
			(!allowUnboundExecution || currentFence !== undefined) &&
			currentFence !== deliveryFence
		) {
			throw new RuntimeHostError(
				"RUNTIME_FENCE_STALE",
				"Runtime delivery fence is stale",
				409,
			);
		}
		return session;
	}

	recoverOperation(input: RecoverOperation) {
		return this.file.update((state) => {
			assertStoreState(state);
			const session = sessionFor(
				state,
				input.requestedHostSessionRef,
				input.binding,
			);
			const currentFence = session.highestFences[input.scope] ?? 0;
			if (
				!Number.isSafeInteger(input.deliveryFence) ||
				input.deliveryFence < 1 ||
				input.deliveryFence < currentFence
			) {
				throw new RuntimeHostError(
					"RUNTIME_FENCE_STALE",
					"Runtime delivery fence is stale",
					409,
				);
			}
			const operation = session.operations[input.operationId];
			if (!operation) {
				session.highestFences[input.scope] = input.deliveryFence;
				return undefined;
			}
			if (
				operation.requestDigest !== input.requestDigest ||
				operation.kind !== input.kind ||
				operation.scope !== input.scope
			) {
				throw new RuntimeHostError(
					"RUNTIME_OPERATION_CONFLICT",
					"Runtime operation was retried with different content",
					409,
				);
			}
			assertExecutionBinding(session, input.binding);
			if (input.deliveryFence > operation.deliveryFence) {
				operation.deliveryFence = input.deliveryFence;
				session.highestFences[input.scope] = input.deliveryFence;
			}
			return structuredClone(session);
		});
	}

	// Protected migration input comes from the Platform producer history, never an HTTP caller.
	migrateLegacyPrincipal(input: {
		migrationId: string;
		hostSessionRef: string;
		agentId: string;
		conversationId: string;
		sessionGeneration: number;
		principal: RuntimePrincipalV1;
		channelId: string;
		executions: {
			executionId: string;
			turnId: string;
			originalOperationDigest: string;
		}[];
	}) {
		return this.file.update((state) => {
			assertStoreState(state);
			const session = state.sessions[input.hostSessionRef];
			if (
				!input.migrationId ||
				!session ||
				session.agentId !== input.agentId ||
				session.conversationId !== input.conversationId ||
				session.sessionGeneration !== input.sessionGeneration ||
				input.principal.kind !== "user"
			)
				runtimeAuthorizationDenied();
			const authority = {
				principal: input.principal,
				channelId: input.channelId,
				migrationId: input.migrationId,
			};
			if (!validStoredAuthority(authority)) runtimeAuthorizationDenied();
			if (session.authority) {
				assertSessionAuthority(session.authority, input);
				if (session.authority.migrationId !== input.migrationId)
					runtimeAuthorizationDenied();
				return;
			}
			const executions = Object.values(session.operations).filter(
				(entry) => entry.kind === "submit-turn",
			);
			if (
				!executions.length ||
				executions.length !== input.executions.length ||
				new Set(input.executions.map((entry) => entry.executionId)).size !==
					executions.length
			)
				runtimeAuthorizationDenied();
			for (const execution of executions) {
				const evidence = input.executions.find(
					(entry) => entry.executionId === execution.executionId,
				);
				if (
					!evidence ||
					evidence.turnId !== execution.turnId ||
					evidence.originalOperationDigest !== execution.requestDigest
				)
					runtimeAuthorizationDenied();
			}
			session.authority = authority;
			session.executionAuthorities = {};
		});
	}

	// Persist an absence fence even when the first submit response and Host reference were lost.
	/** A scoped stop/revocation may precede all local execution evidence. */
	latchMissingWorkspaceCheckpointV1(
		claims: RuntimeExecutionGrantClaimsV2,
		now: RuntimeStoreClock,
	) {
		return this.file.update(
			(state) => {
				assertStoreState(state);
				const currentNow = typeof now === "function" ? now() : now;
				if (
					claims.purpose !== "control" ||
					(claims.reason !== "stop" &&
						claims.reason !== "authorization_revoked") ||
					claims.allowedCommands[0] !== "session.status" ||
					claims.issuedAt > currentNow ||
					claims.expiresAt <= currentNow
				)
					runtimeAuthorizationDenied();
				const key = checkpointControlKey(claims);
				const fence = claims.operation.executionDeliveryFence;
				if (fence < (state.checkpointControlFences?.[key] ?? 0))
					runtimeAuthorizationDenied();
				const ref = state.sessionBindings[sessionBindingKey(claims)];
				if (ref) {
					const session = sessionFor(
						state,
						claims.hostSessionRef ?? ref,
						claims,
						true,
					);
					const scope = `execution:${claims.executionId}`;
					if (fence < (session.highestFences[scope] ?? 0))
						runtimeAuthorizationDenied();
					session.executionAuthorities ??= {};
					applyRuntimeAuthority(
						session.executionAuthorities,
						claims,
						"query",
						currentNow,
					);
					session.highestFences[scope] = fence;
				}
				state.checkpointControlFences ??= {};
				state.checkpointControlFences[key] = fence;
			},
			{ skipUnchanged: true },
		);
	}

	/** Read the original operation without establishing an absence fence. */
	checkpointOperationV1(claims: RuntimeExecutionGrantClaimsV2) {
		const state = this.file.read();
		assertStoreState(state);
		const indexed = state.sessionBindings[sessionBindingKey(claims)];
		if (!indexed) return undefined;
		if (claims.hostSessionRef !== null && claims.hostSessionRef !== indexed)
			runtimeAuthorizationDenied();
		const session = sessionFor(state, indexed, claims, true);
		assertSessionAuthority(session.authority, claims);
		if (
			claims.operation.executionDeliveryFence <
			(session.highestFences[`execution:${claims.executionId}`] ?? 0)
		)
			runtimeAuthorizationDenied();
		return session.operations[claims.executionId];
	}

	recoverOperationV3(
		claims: RuntimeExecutionGrantClaimsV2,
		originalOperationDigest: string,
		now: RuntimeStoreClock = Date.now,
	) {
		return this.file.update((state) => {
			const currentNow = typeof now === "function" ? now() : now;
			assertStoreState(state);
			const indexed = state.sessionBindings[sessionBindingKey(claims)];
			const ref = claims.hostSessionRef ?? indexed;
			let session: StoredSession;
			if (ref) {
				session = sessionFor(state, ref, claims, true);
			} else {
				const hostSessionRef = randomUUID();
				session = {
					hostSessionRef,
					agentId: claims.agentId,
					conversationId: claims.conversationId,
					sessionGeneration: claims.sessionGeneration,
					authority: {
						principal: claims.principal,
						channelId: claims.channelId,
					},
					executionAuthorities: {},
					highestFences: {},
					operations: {},
				};
				state.sessions[hostSessionRef] = session;
				state.sessionBindings[sessionBindingKey(claims)] = hostSessionRef;
			}
			assertSessionAuthority(session.authority, claims);
			const scope = `execution:${claims.executionId}`;
			const fence = claims.operation.executionDeliveryFence;
			if (fence < (session.highestFences[scope] ?? 0))
				runtimeAuthorizationDenied();
			const operation = session.operations[claims.executionId];
			if (
				operation &&
				((operation.kind !== "submit-turn" &&
					operation.kind !== "native-command") ||
					operation.turnId !== claims.turnId ||
					operation.requestDigest !== originalOperationDigest)
			)
				runtimeAuthorizationDenied();
			session.executionAuthorities ??= {};
			const authority = applyRuntimeAuthority(
				session.executionAuthorities,
				claims,
				"query",
				currentNow,
			);
			// Recovery is the durable absence-fence path. Persist its query
			// authority explicitly after the verified session/migration checks.
			authority.executionDeliveryFence = fence;
			session.executionAuthorities[claims.executionId] = authority;
			session.highestFences[scope] = fence;
			if (operation) operation.deliveryFence = fence;
			return { session: structuredClone(session), found: !!operation };
		});
	}

	authorizeRequestV3(
		claims: RuntimeExecutionGrantClaimsV2,
		mode: "query" | "renew" | "generation-cancel" = "query",
		now: RuntimeStoreClock = Date.now,
	) {
		const authorize = (state: RuntimeStoreState) => {
			const currentNow = typeof now === "function" ? now() : now;
			assertStoreState(state);
			if (
				claims.purpose === "business" &&
				claims.allowedCommands[0] !== "turn.stop" &&
				state.checkpointControlFences?.[checkpointControlKey(claims)] !==
					undefined
			)
				runtimeAuthorizationDenied("authorize-checkpoint-control-latched");
			if (!claims.hostSessionRef)
				runtimeAuthorizationDenied("host-session-ref-missing");
			const session = sessionFor(
				state,
				claims.hostSessionRef,
				claims,
				claims.purpose === "control",
			);
			assertExecutionBinding(session, claims);
			assertSessionAuthority(session.authority, claims);
			const executionScope = `execution:${claims.executionId}`;
			const executionFence = claims.operation.executionDeliveryFence;
			if (mode === "generation-cancel") {
				const scope = `generation:${claims.sessionGeneration}`;
				const operation = session.operations[claims.operation.id];
				const control =
					session.executionAuthorities?.[claims.executionId]?.control;
				if (
					claims.purpose !== "control" ||
					claims.reason !== "generation_isolation" ||
					claims.allowedCommands[0] !== "generation.cancel" ||
					claims.operation.kind !== "generation" ||
					executionFence < (session.highestFences[executionScope] ?? 0) ||
					claims.operation.deliveryFence <
						(session.highestFences[scope] ?? 0) ||
					(!operation &&
						claims.operation.deliveryFence === session.highestFences[scope]) ||
					(session.generationBarrier &&
						(session.generationBarrier.generation !==
							claims.sessionGeneration ||
							session.generationBarrier.tombstoneId !== claims.operation.id)) ||
					(control?.reason === "generation_isolation" &&
						control.controlRecordId !== claims.controlRecordId) ||
					(operation &&
						(operation.kind !== "generation-cancel" ||
							operation.scope !== scope ||
							operation.executionId !== claims.executionId ||
							operation.turnId !== claims.turnId ||
							operation.requestDigest !==
								requestDigest({
									kind: "generation-cancel",
									agentId: claims.agentId,
									conversationId: claims.conversationId,
									executionId: claims.executionId,
									turnId: claims.turnId,
									sessionGeneration: claims.sessionGeneration,
									tombstoneId: claims.operation.id,
								})))
				)
					runtimeAuthorizationDenied("generation-cancel-scope-invalid");
			} else if (session.highestFences[executionScope] !== executionFence)
				runtimeAuthorizationDenied("execution-fence-mismatch");
			if (mode === "renew") {
				const execution = session.operations[claims.executionId];
				if (claims.purpose !== "business")
					runtimeAuthorizationDenied("renew-not-business");
				if (
					execution?.result?.outcome !== "accepted" ||
					!["running", "unknown"].includes(execution.result.status)
				)
					runtimeAuthorizationDenied("renew-execution-not-running");
			}
			session.executionAuthorities ??= {};
			const authority = applyRuntimeAuthority(
				session.executionAuthorities,
				claims,
				mode === "generation-cancel" ? "query" : mode,
				currentNow,
			);
			if (mode === "generation-cancel") {
				// The isolation claim advances the original Turn's fence without recovering it.
				session.highestFences[executionScope] = executionFence;
				const execution =
					session.operations[claims.executionId] ?? storeCorrupted();
				execution.deliveryFence = executionFence;
			}
			return {
				session: structuredClone(session),
				authority: structuredClone(authority),
			};
		};
		// A query that changes nothing, such as each business event read, is
		// already durable; it keeps its place in the write order but does not
		// rewrite the file (#1637).
		return this.file.update(authorize, { skipUnchanged: mode === "query" });
	}

	checkRequestV3(
		claims: RuntimeExecutionGrantClaimsV2,
		pendingReceiptAt?: number,
	) {
		const state = this.file.read();
		assertStoreState(state);
		if (!claims.hostSessionRef)
			runtimeAuthorizationDenied("request-host-session-ref-missing");
		const session = sessionFor(
			state,
			claims.hostSessionRef,
			claims,
			claims.purpose === "control",
		);
		assertExecutionBinding(session, claims);
		const authority = session.executionAuthorities?.[claims.executionId];
		if (!authority) runtimeAuthorizationDenied("request-authority-missing");
		if (authority.workerId !== claims.workerId)
			runtimeAuthorizationDenied("request-authority-worker-mismatch");
		if (
			session.highestFences[`execution:${claims.executionId}`] !==
			claims.operation.executionDeliveryFence
		)
			runtimeAuthorizationDenied("request-execution-fence-mismatch");
		if (claims.purpose === "business") {
			if (authority.stopped)
				runtimeAuthorizationDenied("request-business-stopped");
			const pendingRecovery =
				pendingReceiptAt !== undefined &&
				authority.control?.reason === "recovery" &&
				authority.issuedAt <= pendingReceiptAt &&
				pendingReceiptAt < authority.expiresAt;
			if (authority.control !== undefined && !pendingRecovery)
				runtimeAuthorizationDenied(
					authority.control.reason === "recovery"
						? "request-business-recovery-latched"
						: "request-business-control-latched",
				);
			if (authority.authorizationRecordId !== claims.authorizationRecordId)
				runtimeAuthorizationDenied("request-authorization-record-mismatch");
		}
		if (isBrowserControlGrant(claims))
			assertBrowserControlAuthority(authority, claims);
		else if (
			claims.purpose === "control" &&
			authority.control?.controlRecordId !== claims.controlRecordId
		)
			runtimeAuthorizationDenied("request-control-record-mismatch");
		return session;
	}

	/** Query high-water mark is independent of business authorization expiry. */
	latchOriginalEvidenceQuery(
		claims: RuntimeExecutionGrantClaimsV2,
		requestId: string,
	) {
		if (
			typeof requestId !== "string" ||
			requestId.length === 0 ||
			requestId.length > 1024
		)
			runtimeAuthorizationDenied();
		return this.file.update((state) => {
			const checked = this.checkRequestV3(claims);
			if (
				checked.generationBarrier ||
				!checked.nativeSessionRef ||
				(!claims.allowedCommands.includes("session.status") &&
					!claims.allowedCommands.includes("events.persist")) ||
				(claims.purpose === "control" &&
					claims.reason === "generation_isolation")
			)
				runtimeAuthorizationDenied();
			const session = state.sessions[checked.hostSessionRef];
			const authority = session?.executionAuthorities?.[claims.executionId];
			if (!authority) runtimeAuthorizationDenied();
			const previous = authority.evidenceQuery;
			if (
				previous &&
				previous.requestId !== requestId &&
				claims.issuedAt <= previous.issuedAt
			)
				runtimeAuthorizationDenied();
			authority.evidenceQuery = {
				requestId,
				issuedAt: Math.max(previous?.issuedAt ?? 0, claims.issuedAt),
			};
			return previous ? { ...previous } : undefined;
		});
	}

	/** Restore the previous evidence-query latch after an unsuccessful native read. */
	restoreOriginalEvidenceQuery(
		claims: RuntimeExecutionGrantClaimsV2,
		requestId: string,
		previous: { requestId: string; issuedAt: number } | undefined,
	) {
		return this.file.update((state) => {
			const checked = this.checkRequestV3(claims);
			const session = state.sessions[checked.hostSessionRef];
			const authority = session?.executionAuthorities?.[claims.executionId];
			if (!authority || authority.evidenceQuery?.requestId !== requestId)
				return;
			if (previous) authority.evidenceQuery = { ...previous };
			else delete authority.evidenceQuery;
		});
	}

	/** Read only the original accepted submit; never consult its old business lease. */
	assertOriginalEvidenceBinding(
		claims: RuntimeExecutionGrantClaimsV2,
		requestId: string,
		nativeSessionRef: string,
		originalOperationDigest: string,
	): RuntimeOriginalEvidenceBinding {
		const session = this.checkRequestV3(claims);
		const original = session.operations[claims.executionId];
		if (
			session.generationBarrier ||
			session.nativeSessionRef !== nativeSessionRef ||
			session.executionAuthorities?.[claims.executionId]?.evidenceQuery
				?.requestId !== requestId ||
			(original?.kind !== "submit-turn" &&
				original?.kind !== "native-command") ||
			original.turnId !== claims.turnId ||
			original.requestDigest !== originalOperationDigest ||
			original.command.executionId !== claims.executionId ||
			original.command.agentId !== claims.agentId ||
			original.command.conversationId !== claims.conversationId ||
			original.command.sessionGeneration !== claims.sessionGeneration
		)
			runtimeAuthorizationDenied();
		return {
			principal: { ...claims.principal },
			scope: {
				agentId: claims.agentId,
				conversationId: claims.conversationId,
				executionId: claims.executionId,
				sessionGeneration: claims.sessionGeneration,
			},
		};
	}

	recordDeliveredCursor(
		claims: RuntimeExecutionGrantClaimsV2,
		cursor: string,
		now: RuntimeStoreClock = Date.now,
	) {
		return this.recordDeliveredCursors(claims, [cursor], now);
	}

	/**
	 * Records one replay page's cursors, in order, with one durable write; a
	 * re-read page whose cursors are all recorded is not rewritten (#1637).
	 */
	recordDeliveredCursors(
		claims: RuntimeExecutionGrantClaimsV2,
		cursors: readonly string[],
		now: RuntimeStoreClock = Date.now,
		skillEvidence?: { readonly version: 1; readonly containsFact: boolean },
	) {
		return this.file.update(
			(state) => {
				const currentNow = typeof now === "function" ? now() : now;
				if (!claims.hostSessionRef)
					runtimeAuthorizationDenied("event-host-session-ref-missing");
				const session = sessionFor(
					state,
					claims.hostSessionRef,
					claims,
					claims.purpose === "control",
				);
				const authority = assertEventAuthority(session, claims, currentNow);
				if (
					authority.skillEvidenceVersion !== undefined &&
					authority.skillEvidenceVersion !== skillEvidence?.version
				)
					runtimeAuthorizationDenied(
						"skill-evidence-delivery-version-mismatch",
					);
				// Make the incompatible stream durable before a cursor can reach the Worker.
				// Older readers reject this authority field rather than accepting an ACK.
				if (skillEvidence?.containsFact)
					authority.skillEvidenceVersion = skillEvidence.version;
				for (const cursor of cursors) {
					if (
						!authority.deliveredCursors.includes(cursor) &&
						!authority.acknowledgedCursors?.includes(cursor) &&
						authority.confirmedCursor !== cursor
					) {
						// Over the bound, the whole page is refused and nothing is recorded.
						if (authority.deliveredCursors.length >= maximumAcknowledgedCursors)
							runtimeAuthorizationDenied("delivered-cursor-bound");
						authority.deliveredCursors.push(cursor);
					}
				}
			},
			{ skipUnchanged: true },
		);
	}

	checkSkillEvidenceConsumer(
		claims: RuntimeExecutionGrantClaimsV2,
		version?: 1,
	) {
		const session = this.checkRequestV3(claims);
		const required =
			session.executionAuthorities?.[claims.executionId]?.skillEvidenceVersion;
		if (required !== undefined && required !== version)
			runtimeAuthorizationDenied("skill-evidence-consumer-required");
		return session;
	}

	checkAcknowledgableCursor(
		claims: RuntimeExecutionGrantClaimsV2,
		cursor: string,
		skillEvidenceVersion?: 1,
	) {
		const session = this.checkSkillEvidenceConsumer(
			claims,
			skillEvidenceVersion,
		);
		const authority = session.executionAuthorities?.[claims.executionId];
		if (!authority) runtimeAuthorizationDenied("ack-authority-missing");
		if (
			authority.confirmedCursor !== cursor &&
			!authority.acknowledgedCursors?.includes(cursor) &&
			!authority.deliveredCursors.includes(cursor)
		)
			runtimeAuthorizationDenied("ack-cursor-unknown");
		return session;
	}

	acknowledgeCursor(
		claims: RuntimeExecutionGrantClaimsV2,
		cursor: string,
		now: RuntimeStoreClock = Date.now,
		skillEvidenceVersion?: 1,
	) {
		return this.file.update((state) => {
			const currentNow = typeof now === "function" ? now() : now;
			if (!claims.hostSessionRef)
				runtimeAuthorizationDenied("ack-host-session-ref-missing");
			const session = sessionFor(
				state,
				claims.hostSessionRef,
				claims,
				claims.purpose === "control",
			);
			const authority = assertEventAuthority(session, claims, currentNow);
			if (
				authority.skillEvidenceVersion !== undefined &&
				authority.skillEvidenceVersion !== skillEvidenceVersion
			)
				runtimeAuthorizationDenied("skill-evidence-ack-version-mismatch");
			if (
				authority.confirmedCursor === cursor ||
				authority.acknowledgedCursors?.includes(cursor)
			)
				return;
			const index = authority.deliveredCursors.indexOf(cursor);
			if (index < 0) runtimeAuthorizationDenied("ack-cursor-undelivered");
			authority.confirmedCursor = cursor;
			authority.acknowledgedCursors ??= [];
			authority.acknowledgedCursors.push(
				...authority.deliveredCursors.splice(0, index + 1),
			);
			if (authority.acknowledgedCursors.length > maximumAcknowledgedCursors)
				authority.acknowledgedCursors.splice(
					0,
					authority.acknowledgedCursors.length - maximumAcknowledgedCursors,
				);
		});
	}

	/** Read the existing committed event ACK for an active original Execution. */
	async hasOriginalExecutionEventAck(
		reference: RuntimeOriginalExecutionRef & { nativeSessionRef: string },
		cursor: string,
		readNow: () => number,
	) {
		const session = await this.authorizedOriginalExecution(
			{ ...reference, runtimeOperationId: reference.executionId },
			readNow,
		);
		const authority = session.executionAuthorities?.[reference.executionId];
		if (
			!authority ||
			session.agentId !== reference.agentId ||
			session.conversationId !== reference.conversationId ||
			session.sessionGeneration !== reference.sessionGeneration ||
			session.nativeSessionRef !== reference.nativeSessionRef
		)
			runtimeAuthorizationDenied();
		return (
			authority.confirmedCursor === cursor ||
			authority.acknowledgedCursors?.includes(cursor) === true
		);
	}

	authorizePreparedOperation(
		hostSessionRef: string,
		operation: StoredOperation,
		now: number,
	) {
		const state = this.file.read();
		assertStoreState(state);
		const session = state.sessions[hostSessionRef];
		const authority = session?.executionAuthorities?.[operation.executionId];
		if (
			!session?.authority ||
			!authority?.authorizationRecordId ||
			session.generationBarrier ||
			authority.stopped ||
			state.checkpointControlFences?.[
				checkpointControlKey(operation.command)
			] !== undefined ||
			authority.control !== undefined ||
			authority.issuedAt > now ||
			authority.executionDeliveryFence !==
				session.highestFences[`execution:${operation.executionId}`]
		)
			runtimeAuthorizationDenied();
		if (authority.expiresAt <= now)
			runtimeAuthorizationDenied("prepared-business-expired");
	}

	/** A scheduling hint only. Credential release always checks the complete action. */
	canAwaitOriginalAuthorityRenewal(executionId: string, now: number): boolean {
		const result = originalExecutionAdmission(
			this.file.read(),
			{ executionId, runtimeOperationId: executionId },
			now,
		);
		if (result.admissible) return false;
		if (result.reason === "expired") return true;
		const session = result.candidate;
		const authority = session?.executionAuthorities?.[executionId];
		return (
			result.reason === "revoked" &&
			authority?.control?.reason === "recovery" &&
			!authority.stopped &&
			authority.executionDeliveryFence ===
				session?.highestFences[`execution:${executionId}`]
		);
	}

	async authorizeExternalAction(
		action: RuntimeExternalActionAuthorization,
		readNow: () => number,
	) {
		if (
			!action.nativeSessionRef ||
			!action.executionId ||
			!action.runtimeOperationId ||
			!action.operationRef ||
			!action.attemptRef ||
			(action.kind !== "model" && action.kind !== "tool")
		)
			runtimeAuthorizationDenied();
		await this.authorizedOriginalExecution(action, readNow);
	}

	/** Final synchronous committed-state check, called immediately before actual external fetch. */
	assertExternalActionCurrent(
		action: RuntimeExternalActionAuthorization,
		readNow: () => number,
	) {
		this.checkAuthorizedOriginalExecution(this.file.read(), action, readNow);
	}

	/**
	 * Final synchronous check for a prepared V4 business operation before a native
	 * side effect. V4 scopes fences by operation id, so the Execution-keyed
	 * original-evidence check above cannot serve this boundary.
	 */
	assertOperationAuthorityCurrent(
		operationId: string,
		executionId: string,
		sessionGeneration: number,
		readNow: () => number,
	) {
		const state = this.file.read();
		assertStoreState(state);
		const candidates = Object.values(state.sessions).filter(
			(session) =>
				session.sessionGeneration === sessionGeneration &&
				session.operations[operationId]?.executionId === executionId,
		);
		if (candidates.length !== 1) runtimeAuthorizationDenied();
		const session = candidates[0];
		if (!session || session.generationBarrier) runtimeAuthorizationDenied();
		const operation = session.operations[operationId];
		if (
			!operation ||
			(operation.kind !== "submit-turn" &&
				operation.kind !== "native-command" &&
				operation.kind !== "supplement")
		)
			runtimeAuthorizationDenied();
		const authority = session.executionAuthorities?.[executionId];
		const now = readNow();
		if (
			!authority?.authorizationRecordId ||
			authority.stopped ||
			authority.control !== undefined ||
			authority.issuedAt > now
		)
			runtimeAuthorizationDenied();
		if (authority.expiresAt <= now)
			runtimeAuthorizationDenied("operation-business-expired");
	}

	hasPreparedPaseoStop(
		effect: "compact" | "skill",
		scope: RuntimePinnedExecutionKeyScopeV4,
		hostSessionRef: string,
		nativeSessionRef: string,
		authorizationRecordId: string,
		readNow: () => number = Date.now,
	): boolean {
		const state = this.file.read();
		assertStoreState(state);
		const session = state.sessions[hostSessionRef];
		if (
			!session ||
			session.generationBarrier ||
			session.nativeSessionRef !== nativeSessionRef ||
			session.sessionGeneration !== scope.sessionGeneration
		)
			return false;
		const original = session.operations[scope.executionId];
		const authority = session.executionAuthorities?.[scope.executionId];
		if (
			!original ||
			(effect === "compact"
				? original.command.schemaVersion !== 2 ||
					original.command.kind !== "native-command" ||
					original.command.capabilityName !== "compact"
				: original.command.kind !== "submit-turn" ||
					!original.command.nativeSkill) ||
			original.command.nativeSessionRef !== nativeSessionRef ||
			!isDeepStrictEqual(original.keyScopeV4, scope) ||
			original.result?.outcome !== "accepted" ||
			original.result.status !== "running" ||
			authority?.stopped !== true ||
			(authority.control?.reason !== "stop" &&
				authority.control?.reason !== "authorization_revoked") ||
			authority.controlDeliveryFence === undefined ||
			authority.authorizationRecordId !== authorizationRecordId ||
			authority.executionDeliveryFence !== session.highestFences[original.scope]
		)
			return false;
		const matchesPreparedStop = (operation: StoredOperation) =>
			operation.command.kind === "stop" &&
			operation.command.nativeSessionRef === nativeSessionRef &&
			operation.executionId === scope.executionId &&
			operation.turnId === scope.turnId &&
			operation.state === "prepared" &&
			operation.deliveryFence === authority.controlDeliveryFence &&
			session.highestFences[operation.scope] === operation.deliveryFence;
		const stop = authority.control.stop;
		if (stop) {
			if (stop.expiresAt <= readNow()) return false;
			const operation = session.operations[stop.operationId];
			// A signed Stop is latched before its Driver operation is prepared.
			// This hint only keeps the original observer alive for that control.
			return operation
				? matchesPreparedStop(operation)
				: session.highestFences[`stop:${stop.operationId}`] === undefined;
		}
		// Older journals only identify the control after its Stop is prepared.
		return (
			authority.control.reason === "stop" &&
			Object.values(session.operations).filter(matchesPreparedStop).length === 1
		);
	}

	/** Current original business lease; metadata deadlines never extend execution authority. */
	currentOperationBusinessDeadline(
		binding: SessionBinding & { executionId: string },
		readNow: () => number,
	) {
		this.assertOperationAuthorityCurrent(
			binding.executionId,
			binding.executionId,
			binding.sessionGeneration,
			readNow,
		);
		const original = this.readOriginalExecutionKeyScopeV4(binding);
		if (!original) runtimeAuthorizationDenied();
		const state = this.file.read();
		const authority =
			state.sessions[original.hostSessionRef]?.executionAuthorities?.[
				binding.executionId
			];
		if (!authority) runtimeAuthorizationDenied();
		return authority.expiresAt;
	}

	/** §13.5.6: installation authority binds a live original Session, not a Turn lease. */
	private installationSession(
		state: RuntimeStoreState,
		reference: RuntimeOriginalExecutionRef,
	) {
		assertStoreState(state);
		const hostRef = state.sessionBindings[sessionBindingKey(reference)];
		const session = hostRef ? state.sessions[hostRef] : undefined;
		const operation = session?.operations[reference.executionId];
		if (
			!session?.authority ||
			session.generationBarrier ||
			!operation ||
			(operation.kind !== "submit-turn" &&
				operation.kind !== "native-command") ||
			operation.executionId !== reference.executionId ||
			operation.state !== "resolved" ||
			operation.result?.outcome !== "accepted" ||
			session.agentId !== reference.agentId ||
			session.conversationId !== reference.conversationId ||
			session.sessionGeneration !== reference.sessionGeneration ||
			session.authority.principal.kind !== "user"
		)
			runtimeAuthorizationDenied();
		return session;
	}
	assertInstallationSessionBindingCurrent(
		reference: RuntimeOriginalExecutionRef,
		principal: RuntimePrincipalV1,
		_readNow: () => number,
	) {
		const session = this.installationSession(this.file.read(), reference);
		if (
			principal.kind !== "user" ||
			!isDeepStrictEqual(session.authority?.principal, principal)
		)
			runtimeAuthorizationDenied();
	}
	async resolveInstallationSessionBinding(
		reference: RuntimeOriginalExecutionRef,
		_readNow: () => number,
	) {
		const session = this.installationSession(
			await this.file.readCommitted(),
			reference,
		);
		return {
			principal: structuredClone(
				session.authority?.principal ?? runtimeAuthorizationDenied(),
			),
			scope: structuredClone(reference),
		};
	}
	async resolveInstallationSessionHostRef(
		reference: RuntimeOriginalExecutionRef,
		_readNow: () => number,
	) {
		return this.installationSession(await this.file.readCommitted(), reference)
			.hostSessionRef;
	}

	/** Read-only admission check for a separately authorized installation command. */
	assertOriginalExecutionBindingCurrent(
		reference: RuntimeOriginalExecutionRef,
		principal: RuntimePrincipalV1,
		readNow: () => number,
	) {
		const session = this.checkAuthorizedOriginalExecution(
			this.file.read(),
			{ ...reference, runtimeOperationId: reference.executionId },
			readNow,
		);
		if (
			session.agentId !== reference.agentId ||
			session.conversationId !== reference.conversationId ||
			session.sessionGeneration !== reference.sessionGeneration ||
			session.authority?.principal.kind !== principal.kind ||
			session.authority.principal.id !== principal.id
		)
			runtimeAuthorizationDenied();
	}

	async resolveOriginalExecutionBinding(
		reference: RuntimeOriginalExecutionRef,
		readNow: () => number,
	) {
		const session = await this.authorizedOriginalExecution(
			{ ...reference, runtimeOperationId: reference.executionId },
			readNow,
		);
		if (
			session.agentId !== reference.agentId ||
			session.conversationId !== reference.conversationId ||
			session.sessionGeneration !== reference.sessionGeneration ||
			!session.authority
		)
			runtimeAuthorizationDenied();
		return {
			principal: structuredClone(session.authority.principal),
			scope: {
				agentId: session.agentId,
				conversationId: session.conversationId,
				sessionGeneration: session.sessionGeneration,
				executionId: reference.executionId,
			},
		};
	}

	/**
	 * Host session ref of the same authorized original Execution. The Connection
	 * install receiver binds it as the local `hostRef`; it is never request input.
	 */
	async resolveOriginalExecutionHostSessionRef(
		reference: RuntimeOriginalExecutionRef,
		readNow: () => number,
	): Promise<string> {
		const session = await this.authorizedOriginalExecution(
			{ ...reference, runtimeOperationId: reference.executionId },
			readNow,
		);
		if (
			session.agentId !== reference.agentId ||
			session.conversationId !== reference.conversationId ||
			session.sessionGeneration !== reference.sessionGeneration ||
			!session.authority ||
			typeof session.hostSessionRef !== "string" ||
			!session.hostSessionRef
		)
			runtimeAuthorizationDenied();
		return session.hostSessionRef;
	}

	private async authorizedOriginalExecution(
		action: {
			nativeSessionRef?: string;
			executionId: string;
			runtimeOperationId: string;
		},
		readNow: () => number,
	) {
		return this.checkAuthorizedOriginalExecution(
			await this.file.readCommitted(),
			action,
			readNow,
		);
	}

	private checkAuthorizedOriginalExecution(
		state: RuntimeStoreState,
		action: {
			nativeSessionRef?: string;
			executionId: string;
			runtimeOperationId: string;
		},
		readNow: () => number,
	) {
		assertStoreState(state);
		// A queued durable write may outlive the Grant being checked.
		const result = originalExecutionAdmission(state, action, readNow());
		if (!result.admissible) runtimeAuthorizationDenied();
		return result.session;
	}

	/**
	 * #4358 I3 (Spec §9.3.2): read-only check of one original accepted
	 * reference against committed state. It runs the same admission predicate
	 * as the business path, writes nothing and never reaches the Driver.
	 */
	async checkOriginalAdmissionV1(
		scope: RuntimeOriginalAdmissionScopeV1,
		platformSessionGeneration: number,
		readNow: () => number,
	): Promise<RuntimeOriginalAdmissionHostResultV1> {
		const state = await this.file.readCommitted();
		assertStoreState(state);
		const result = originalExecutionAdmission(
			state,
			{
				executionId: scope.executionId,
				runtimeOperationId: scope.originalOperationId,
			},
			readNow(),
		);
		const session = result.admissible ? result.session : result.candidate;
		// Spec §9.3.2: the whole original scope is confirmed before any predicate
		// denial or Host fact is reported, so a replaced scope never reads as the
		// original generation's barrier or fence rejection.
		const unverified = (
			reason: "scope_mismatch" | "original_binding_unavailable",
		): RuntimeOriginalAdmissionHostResultV1 => ({
			decision: "denied",
			reason,
			hostBarrier: "unavailable",
			hostExecutionFence: null,
		});
		if (!session)
			return unverified(
				!result.admissible && result.reason === "scope_mismatch"
					? "scope_mismatch"
					: "original_binding_unavailable",
			);
		const authority = session.executionAuthorities?.[scope.executionId];
		if (!session.authority || !authority?.authorizationRecordId)
			return unverified("original_binding_unavailable");
		if (
			session.agentId !== scope.agentId ||
			session.conversationId !== scope.conversationId ||
			session.sessionGeneration !== scope.sessionGeneration ||
			session.authority.principal.kind !== scope.principal.kind ||
			session.authority.principal.id !== scope.principal.id ||
			authority.authorizationRecordId !== scope.authorizationRecordId
		)
			return unverified("scope_mismatch");
		const facts: Pick<
			RuntimeOriginalAdmissionHostResultV1,
			"hostBarrier" | "hostExecutionFence"
		> = {
			hostBarrier: !session.generationBarrier
				? "none"
				: session.generationBarrier.state === "confirmed"
					? "confirmed"
					: "active",
			hostExecutionFence:
				session.highestFences[`execution:${scope.executionId}`] ?? null,
		};
		if (!result.admissible)
			return { decision: "denied", reason: result.reason, ...facts };
		// The business path rejects this as `authority-fence-regressed`.
		if (
			isExecutionDeliveryFenceRegressed(scope.executionDeliveryFence, authority)
		)
			return { decision: "denied", reason: "stale_fence", ...facts };
		// Platform only raises a generation after this Host confirmed its barrier.
		if (
			scope.executionDeliveryFence > authority.executionDeliveryFence ||
			platformSessionGeneration !== scope.sessionGeneration
		)
			return { decision: "unproven", reason: "unknown", ...facts };
		return { decision: "admissible", ...facts };
	}

	activateGenerationBarrier(
		hostSessionRef: string,
		binding: SessionBinding,
		tombstoneId: string,
	) {
		return this.file.update((state) => {
			const session = sessionFor(state, hostSessionRef, binding, true);
			if (
				session.generationBarrier &&
				(session.generationBarrier.generation !== binding.sessionGeneration ||
					session.generationBarrier.tombstoneId !== tombstoneId)
			) {
				throw new RuntimeHostError(
					"RUNTIME_GENERATION_BARRIER_CONFLICT",
					"Runtime generation is already isolated",
					409,
				);
			}
			session.generationBarrier ??= {
				generation: binding.sessionGeneration,
				tombstoneId,
				state: "active",
			};
			return structuredClone(session);
		});
	}

	confirmGenerationBarrier(hostSessionRef: string, tombstoneId: string) {
		return this.file.update((state) => {
			const session = state.sessions[hostSessionRef] ?? storeCorrupted();
			if (session.generationBarrier?.tombstoneId !== tombstoneId)
				storeCorrupted();
			session.generationBarrier.state = "confirmed";
		});
	}
}

function sortValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortValue);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => [key, sortValue(entry)]),
	);
}

export function requestDigest(value: unknown) {
	return createHash("sha256")
		.update(JSON.stringify(sortValue(value)))
		.digest("base64url");
}
