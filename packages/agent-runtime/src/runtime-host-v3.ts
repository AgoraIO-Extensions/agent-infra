import { createHash } from "node:crypto";
import {
	type RuntimeAuthorizationRenewRequestV3,
	RuntimeAuthorizationRenewRequestV3Schema,
	type RuntimeBrowserHandoffRequestV3,
	RuntimeBrowserHandoffRequestV3Schema,
	type RuntimeBrowserHandoffResponseV3,
	RuntimeBrowserHandoffResponseV3Schema,
	type RuntimeBrowserSideEffectConfirmationRequestV3,
	RuntimeBrowserSideEffectConfirmationRequestV3Schema,
	type RuntimeBrowserSideEffectConfirmationResponseV3,
	RuntimeBrowserSideEffectConfirmationResponseV3Schema,
	type RuntimeEventAckRequestV3,
	RuntimeEventAckRequestV3Schema,
	type RuntimeEventPersistRequestV3,
	RuntimeEventPersistRequestV3Schema,
	RuntimeEventSchema,
	type RuntimeExecutionGrantClaimsV2,
	type RuntimeGenerationCancelRequestV3,
	RuntimeGenerationCancelRequestV3Schema,
	type RuntimeNativeCapabilityRequestV3,
	RuntimeNativeCapabilityRequestV3Schema,
	type RuntimeOperationResponseV1,
	type RuntimeOperationResponseV2,
	type RuntimeOriginalBindingResponseV3,
	type RuntimeStatusRequestV3,
	RuntimeStatusRequestV3Schema,
	type RuntimeStatusResponseV3,
	type RuntimeStopRequestV3,
	RuntimeStopRequestV3Schema,
	type RuntimeSubmitTurnRequestV3,
	RuntimeSubmitTurnRequestV3Schema,
	type RuntimeSupplementRequestV3,
	RuntimeSupplementRequestV3Schema,
} from "@agent-infra/contracts/runtime";

import type {
	RuntimeDriver,
	RuntimeDriverExecutionContextV1,
	RuntimeOriginalEvidenceBinding,
	RuntimeOriginalEvidenceReadContext,
} from "./driver.js";
import {
	type NativeSessionUnavailableDiagnostic,
	RuntimeHostError,
} from "./errors.js";
import {
	type FileRuntimeStore,
	isRuntimeTurnNotSubmittedResult,
	requestDigest,
	type StoredOperation,
	type StoredSession,
} from "./file-runtime-store.js";
import {
	type RuntimeGrantValidationOptionsV2,
	validateRuntimeExecutionGrantV2,
} from "./grant-v2.js";
import { runtimeAuthorizationDenied } from "./runtime-authorization.js";
import {
	type RuntimeControlBindingV1,
	type RuntimeControlMarkV1,
	type RuntimeControlObserverV1,
	runtimeControlRejectionReasonV1,
	withRuntimeControlObservationV1,
} from "./runtime-control-observation.js";

function controlBindingV1(
	request: RuntimeStopRequestV3,
	claims: RuntimeExecutionGrantClaimsV2,
): RuntimeControlBindingV1 {
	return {
		agentId: request.agentId,
		conversationId: request.conversationId,
		executionId: request.executionId,
		turnId: request.turnId,
		sessionGeneration: request.sessionGeneration,
		executionDeliveryFence: request.operation.executionDeliveryFence,
		stopRequestId: request.operation.id,
		controlFence: request.operation.deliveryFence,
		controlPurpose: claims.purpose,
		...(claims.purpose === "control"
			? {
					controlRecordId: claims.controlRecordId,
					controlReason: claims.reason,
				}
			: { authorizationRecordId: claims.authorizationRecordId }),
	};
}

interface Options {
	checkpoint?: {
		sequence: number;
		hasLocalRound?(executionId: string, sequence: number): boolean;
		assertBinding(request: RuntimeStatusRequestV3): void;
	};

	store: FileRuntimeStore;
	driver: RuntimeDriver;
	grantValidation: RuntimeGrantValidationOptionsV2;
	dispatch: (
		hostSessionRef: string,
		operation: StoredOperation,
		allowBusinessExecution?: boolean,
		context?: RuntimeDriverExecutionContextV1,
	) => Promise<RuntimeOperationResponseV1 | RuntimeOperationResponseV2>;
	serialize: <T>(key: string, work: () => Promise<T>) => Promise<T>;
	/** #4358 I2: observes stop stages only; never consulted for a decision. */
	controlObserver?: RuntimeControlObserverV1;
	executeBrowserHandoff?: (
		request: RuntimeBrowserHandoffRequestV3,
		claims: RuntimeExecutionGrantClaimsV2,
		signal: AbortSignal,
	) => Promise<Pick<RuntimeBrowserHandoffResponseV3, "record" | "view">>;
	executeBrowserSideEffect?: (
		request: RuntimeBrowserSideEffectConfirmationRequestV3,
		claims: RuntimeExecutionGrantClaimsV2,
		signal: AbortSignal,
	) => Promise<
		Pick<
			RuntimeBrowserSideEffectConfirmationResponseV3,
			"phase" | "failureCode"
		>
	>;
}

function nativeRequired(diagnostic: NativeSessionUnavailableDiagnostic): never {
	throw new RuntimeHostError(
		"RUNTIME_SESSION_UNAVAILABLE",
		"Runtime session could not be recovered",
		503,
		false,
		undefined,
		diagnostic,
	);
}

/**
 * 从 StoredSession 推断原生会话不可用时的状态类别（#3017）。
 * 不含 ID、路径或会话内容，只反映操作和恢复的粗粒度状态。
 */
function nativeSessionStateCategory(
	session: StoredSession,
): NativeSessionUnavailableDiagnostic extends `${infer _}:${infer S}`
	? S
	: never {
	if (session.recovery?.status === "blocked") return "recovery_blocked";
	const ops = Object.values(session.operations);
	if (ops.length === 0) return "no_operations";
	if (ops.some((op) => op.state === "prepared")) return "prepared_no_native";
	if (
		ops.some(
			(op) => op.state === "resolved" && op.result?.outcome === "unknown",
		)
	)
		return "unknown_no_native";
	return "unbound";
}
function invalidDriver(): never {
	throw new RuntimeHostError(
		"RUNTIME_DRIVER_INVALID",
		"Runtime Driver response is invalid",
		503,
		true,
	);
}
function nativeUnsupported(): never {
	throw new RuntimeHostError(
		"RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
		"Native capability execution is unavailable for this runtime",
		409,
	);
}

function parseRequest<T>(
	schema: {
		safeParse(value: unknown): { success: true; data: T } | { success: false };
	},
	value: unknown,
): T {
	const result = schema.safeParse(value);
	if (!result.success)
		throw new RuntimeHostError(
			"RUNTIME_REQUEST_INVALID",
			"Runtime request is invalid",
			400,
		);
	return result.data;
}

async function abortable<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	let listener: (() => void) | undefined;
	if (signal.aborted) {
		void promise.catch(() => undefined);
		signal.throwIfAborted();
	}
	try {
		signal.throwIfAborted();
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				listener = () => reject(signal.reason);
				signal.addEventListener("abort", listener, { once: true });
			}),
		]);
	} finally {
		if (listener) signal.removeEventListener("abort", listener);
	}
}

export class RuntimeHostV3 {
	private readonly recoveryGuards = new Map<
		string,
		Set<{
			controller: AbortController;
			done: Promise<void>;
			recoveryGenerationKey: string;
		}>
	>();
	private readonly closedRecoveryGenerations = new Set<string>();
	private readonly lifetime = new AbortController();
	private closed = false;
	constructor(private readonly options: Options) {}

	async close() {
		if (this.closed) return;
		this.closed = true;
		const keys = [...this.recoveryGuards.keys()];
		this.lifetime.abort();
		await Promise.allSettled(
			[...this.recoveryGuards.values()].flatMap((guards) =>
				[...guards].map((guard) => guard.done),
			),
		);
		await Promise.allSettled(
			keys.map((key) => this.options.serialize(key, async () => undefined)),
		);
	}

	private assertOpen() {
		if (this.closed) nativeRequired("assertOpen:host_closed");
	}

	private async abortRecovery(key: string, recoveryGenerationKey: string) {
		const guards = [...(this.recoveryGuards.get(key) ?? [])];
		const matching = guards.filter(
			(guard) => guard.recoveryGenerationKey === recoveryGenerationKey,
		);
		for (const guard of matching) guard.controller.abort();
		await Promise.allSettled(matching.map((guard) => guard.done));
	}

	private nativeSkillReadContext(
		request: RuntimeNativeCapabilityRequestV3,
		verification: unknown,
		signal: AbortSignal,
		claims: RuntimeExecutionGrantClaimsV2,
	) {
		const now = this.options.grantValidation.now ?? Date.now;
		const expiresAt = Math.min(claims.expiresAt, now() + 30_000);
		if (!Number.isSafeInteger(expiresAt) || expiresAt <= now())
			nativeRequired("nativeCapability:unbound");
		const controller = new AbortController();
		const active = AbortSignal.any([
			this.lifetime.signal,
			controller.signal,
			signal,
		]);
		const timer = setTimeout(
			() => controller.abort(),
			Math.max(0, expiresAt - now()),
		);
		timer.unref();
		const binding: RuntimeOriginalEvidenceBinding = {
			principal: request.principal,
			scope: {
				agentId: request.agentId,
				conversationId: request.conversationId,
				executionId: request.executionId,
				sessionGeneration: request.sessionGeneration,
			},
		};
		const assertCurrent = () => {
			active.throwIfAborted();
			if (expiresAt <= now()) nativeRequired("nativeCapability:unbound");
			this.assertOpen();
			this.validate(request, "native-capability.invoke", verification);
			this.options.store.getSessionForQuery(
				request.hostSessionRef,
				request,
				request.operation.deliveryFence,
				true,
			);
			return binding;
		};
		const nativeSkillSession = this.options.store.getSessionForQuery(
			request.hostSessionRef,
			request,
			request.operation.deliveryFence,
			true,
		);
		return {
			nativeSessionRef:
				nativeSkillSession.nativeSessionRef ??
				nativeRequired(
					`nativeCapability:${nativeSessionStateCategory(nativeSkillSession)}`,
				),
			allowUnboundExecution: request.operation.kind === "execution",
			active,
			signal: active,
			expiresAt,
			assertCurrent,
			revalidate: async () => {
				assertCurrent();
				return assertCurrent();
			},
			close: () => {
				clearTimeout(timer);
				controller.abort();
			},
		};
	}

	async nativeCapability(
		value: RuntimeNativeCapabilityRequestV3,
		verification: unknown,
		signal: AbortSignal,
	) {
		this.assertOpen();
		const request = RuntimeNativeCapabilityRequestV3Schema.parse(value);
		const claims = this.validate(
			request,
			"native-capability.invoke",
			verification,
		);
		if (claims.purpose !== "business") runtimeAuthorizationDenied();
		if (
			request.operation.kind !== "execution" ||
			request.operation.id !== request.executionId ||
			request.operation.deliveryFence !==
				request.operation.executionDeliveryFence ||
			createHash("sha256").update(request.parameters).digest("hex") !==
				request.parametersDigest
		)
			runtimeAuthorizationDenied();
		const read = this.nativeSkillReadContext(
			request,
			verification,
			signal,
			claims,
		);
		let capabilityName: string;
		try {
			read.assertCurrent();
			const metadataReader = this.options.driver.readNativeMetadataV1;
			if (!metadataReader) {
				throw new RuntimeHostError(
					"RUNTIME_NATIVE_CAPABILITY_UNSUPPORTED",
					"Native Skill execution is unavailable for this runtime",
					409,
				);
			}
			const selector =
				request.capabilityKind === "command" ? "commands" : "skills";
			const expectedAvailability =
				request.capabilityKind === "command" ? "available" : "discovered";
			const projection = await metadataReader.call(
				this.options.driver,
				selector,
				read,
			);
			await read.revalidate();
			if (projection.selector !== selector) invalidDriver();
			if (projection.revision !== request.directoryRevision) {
				throw new RuntimeHostError(
					"RUNTIME_NATIVE_CAPABILITY_STALE",
					"Native Skill directory is no longer current",
					409,
				);
			}
			const capability = projection.capabilities.find(
				(entry) =>
					entry.id === request.capabilityId &&
					entry.kind === request.capabilityKind,
			);
			if (
				!capability ||
				capability.availability !== expectedAvailability ||
				capability.source.version !== request.capabilitySourceVersion
			) {
				throw new RuntimeHostError(
					"RUNTIME_NATIVE_CAPABILITY_UNAVAILABLE",
					"Native capability is unavailable",
					409,
				);
			}
			capabilityName = capability.name;
			await read.revalidate();
			const response = await this.options.serialize(
				this.options.store.sessionQueueKey(request),
				async () => {
					this.assertOpen();
					this.validate(request, "native-capability.invoke", verification);
					const latestProjection =
						await this.options.driver.readNativeMetadataV1?.call(
							this.options.driver,
							selector,
							read,
						);
					if (!latestProjection)
						throw new RuntimeHostError(
							"RUNTIME_NATIVE_CAPABILITY_STALE",
							"Native Skill directory is no longer current",
							409,
						);
					if (
						latestProjection.selector !== selector ||
						latestProjection.revision !== request.directoryRevision
					)
						throw new RuntimeHostError(
							"RUNTIME_NATIVE_CAPABILITY_STALE",
							"Native Skill directory is no longer current",
							409,
						);
					const latestCapability = latestProjection.capabilities.find(
						(entry) =>
							entry.id === request.capabilityId &&
							entry.kind === request.capabilityKind,
					);
					if (
						!latestCapability ||
						latestCapability.name !== capabilityName ||
						latestCapability.availability !== expectedAvailability ||
						latestCapability.source.version !== request.capabilitySourceVersion
					)
						throw new RuntimeHostError(
							"RUNTIME_NATIVE_CAPABILITY_STALE",
							"Native Skill is no longer current",
							409,
						);
					const prepared = await this.options.store.prepareOperation({
						authorization: claims,
						now: this.options.grantValidation.now ?? Date.now,
						requestedHostSessionRef: request.hostSessionRef,
						binding: request,
						operationId: request.executionId,
						kind:
							request.capabilityKind === "command"
								? "native-command"
								: "submit-turn",
						scope: `execution:${request.executionId}`,
						deliveryFence: request.operation.deliveryFence,
						requestDigest: requestDigest({
							kind: "native-capability",
							agentId: request.agentId,
							conversationId: request.conversationId,
							executionId: request.executionId,
							turnId: request.turnId,
							sessionGeneration: request.sessionGeneration,
							capabilityId: request.capabilityId,
							directoryRevision: request.directoryRevision,
							parametersDigest: request.parametersDigest,
							capabilityKind: request.capabilityKind,
							capabilitySourceVersion: request.capabilitySourceVersion,
						}),
						command: (nativeSessionRef) => {
							if (!nativeSessionRef) nativeRequired("nativeCapability:unbound");
							if (request.capabilityKind === "command") {
								const create = this.options.driver.createNativeCommandCommand;
								if (!create) nativeUnsupported();
								return create.call(this.options.driver, {
									schemaVersion: 1,
									kind: "native-command",
									operationId: request.executionId,
									agentId: request.agentId,
									conversationId: request.conversationId,
									executionId: request.executionId,
									turnId: request.turnId,
									sessionGeneration: request.sessionGeneration,
									nativeSessionRef,
									capabilityId: request.capabilityId,
									directoryRevision: request.directoryRevision,
									parameters: request.parameters,
									parametersDigest: request.parametersDigest,
									capabilityName,
									capabilitySourceVersion: request.capabilitySourceVersion,
								});
							}
							const create = this.options.driver.createNativeSkillCommand;
							if (!create) nativeUnsupported();
							const resolve = this.options.driver.resolveNativeSkillBinding;
							if (!resolve) nativeUnsupported();
							const skillBinding = resolve.call(this.options.driver, {
								nativeSessionRef,
								capabilityName,
								capabilitySourceVersion: latestCapability.source.version,
								directoryRevision: request.directoryRevision,
							});
							return create.call(this.options.driver, {
								schemaVersion: 1,
								kind: "native-capability",
								operationId: request.executionId,
								agentId: request.agentId,
								conversationId: request.conversationId,
								executionId: request.executionId,
								turnId: request.turnId,
								sessionGeneration: request.sessionGeneration,
								nativeSessionRef,
								capabilityId: request.capabilityId,
								directoryRevision: request.directoryRevision,
								parameters: request.parameters,
								parametersDigest: request.parametersDigest,
								capabilityName,
								capabilitySourceVersion: latestCapability.source.version,
								packageDigest: skillBinding.packageDigest,
								manifestDigest: skillBinding.manifestDigest,
							});
						},
					});
					return this.options.dispatch(
						prepared.session.hostSessionRef,
						prepared.operation,
					);
				},
			);
			return { ...response, schemaVersion: 3 as const };
		} finally {
			read.close();
		}
	}

	private async recoverEvidence(
		request: RuntimeStatusRequestV3 | RuntimeEventPersistRequestV3,
		claims: RuntimeExecutionGrantClaimsV2,
		verification: unknown,
		session: StoredSession,
		signal?: AbortSignal,
		skipLatched = false,
	) {
		const recover = this.options.driver.recoverOriginalEvidence;
		const nativeSessionRef = session.nativeSessionRef;
		const key = this.options.store.sessionQueueKey(request);
		const recoveryGenerationKey = JSON.stringify([
			key,
			request.sessionGeneration,
			request.executionId,
		]);
		if (
			!recover ||
			!nativeSessionRef ||
			session.generationBarrier ||
			this.closedRecoveryGenerations.has(recoveryGenerationKey) ||
			(claims.purpose === "control" && claims.reason === "generation_isolation")
		)
			return;
		if (
			skipLatched &&
			session.executionAuthorities?.[request.executionId]?.evidenceQuery
		)
			return;
		const originalOperationDigest =
			session.operations[request.executionId]?.requestDigest;
		if (!originalOperationDigest) invalidDriver();
		const queryClaims = { ...claims, hostSessionRef: session.hostSessionRef };
		const controller = new AbortController();
		const active = AbortSignal.any([
			controller.signal,
			this.lifetime.signal,
			...(signal ? [signal] : []),
		]);
		const now = this.options.grantValidation.now ?? Date.now;
		const expiresAt = Math.min(claims.expiresAt, now() + 30_000);
		const timer = setTimeout(
			() => controller.abort(),
			Math.max(0, expiresAt - now()),
		);
		timer.unref();
		const assertCurrent = () => {
			active.throwIfAborted();
			if (
				this.closedRecoveryGenerations.has(recoveryGenerationKey) ||
				now() >= expiresAt
			)
				nativeRequired("recoverEvidence:unbound");
			const allowedCommand = claims.allowedCommands[0];
			if (!allowedCommand) nativeRequired("recoverEvidence:unbound");
			this.validate(request, allowedCommand, verification);
			return this.options.store.assertOriginalEvidenceBinding(
				queryClaims,
				request.requestId,
				nativeSessionRef,
				originalOperationDigest,
			);
		};
		const read: RuntimeOriginalEvidenceReadContext = {
			signal: active,
			expiresAt,
			assertCurrent,
			commit: async <T>(write: () => Promise<T>) =>
				abortable(
					this.options.serialize(key, async () => {
						assertCurrent();
						// Keep Host ordering until the Driver's durable write actually settles.
						return await write();
					}),
					active,
				),
		};
		const work = async () => {
			let previousEvidenceQuery:
				| { requestId: string; issuedAt: number }
				| undefined;
			try {
				previousEvidenceQuery = await abortable(
					this.options.serialize(key, async () => {
						active.throwIfAborted();
						const allowedCommand = claims.allowedCommands[0];
						if (!allowedCommand) nativeRequired("recoverEvidence:unbound");
						this.validate(request, allowedCommand, verification);
						if (this.closedRecoveryGenerations.has(recoveryGenerationKey))
							nativeRequired("recoverEvidence:unbound");
						return this.options.store.latchOriginalEvidenceQuery(
							queryClaims,
							request.requestId,
						);
					}),
					active,
				);
				assertCurrent();
				try {
					await recover.call(
						this.options.driver,
						{
							nativeSessionRef,
							executionId: request.executionId,
							recoveryRequestId: request.requestId,
						},
						read,
					);
				} catch (error) {
					if (
						error instanceof RuntimeHostError &&
						error.driverFailureKind === "session_recovery_failed"
					)
						throw new RuntimeHostError(
							"RUNTIME_SESSION_RECOVERY_FAILED",
							"Runtime Session recovery failed",
							503,
							false,
							"session_recovery_failed",
						);
					invalidDriver();
				}
			} catch (error) {
				// A failed native recovery must not leave an evidence-query latch that
				// blocks a later authorized retry. Restore the prior high-water mark only
				// while this request still owns the current latch.
				try {
					await this.options.serialize(key, async () =>
						this.options.store.restoreOriginalEvidenceQuery(
							queryClaims,
							request.requestId,
							previousEvidenceQuery,
						),
					);
				} catch (cleanupError) {
					throw new AggregateError(
						[error, cleanupError],
						"Runtime evidence-query cleanup failed",
					);
				}
				throw error;
			}
		};
		const guard = {
			controller,
			done: Promise.resolve(),
			recoveryGenerationKey,
		};
		const guards = this.recoveryGuards.get(key) ?? new Set();
		this.recoveryGuards.set(key, guards);
		guards.add(guard);
		guard.done = work().finally(() => {
			clearTimeout(timer);
			guards.delete(guard);
			if (guards.size === 0) this.recoveryGuards.delete(key);
		});
		try {
			await abortable(guard.done, active);
		} finally {
			controller.abort();
		}
	}

	private validate(
		request:
			| RuntimeSubmitTurnRequestV3
			| RuntimeNativeCapabilityRequestV3
			| RuntimeSupplementRequestV3
			| RuntimeStopRequestV3
			| RuntimeStatusRequestV3
			| RuntimeGenerationCancelRequestV3
			| RuntimeAuthorizationRenewRequestV3
			| RuntimeEventPersistRequestV3
			| RuntimeEventAckRequestV3
			| RuntimeBrowserHandoffRequestV3
			| RuntimeBrowserSideEffectConfirmationRequestV3,
		command: RuntimeExecutionGrantClaimsV2["allowedCommands"][0],
		verification: unknown,
	) {
		return validateRuntimeExecutionGrantV2(
			request,
			command,
			verification,
			this.options.grantValidation,
		);
	}

	async browserHandoff(
		value: RuntimeBrowserHandoffRequestV3,
		verification: unknown,
		signal: AbortSignal,
	): Promise<RuntimeBrowserHandoffResponseV3> {
		this.assertOpen();
		const request = parseRequest(RuntimeBrowserHandoffRequestV3Schema, value);
		const claims = this.validate(request, "browser.handoff", verification);
		if (
			claims.purpose !== "control" ||
			claims.reason !== "browser_handoff" ||
			!this.options.executeBrowserHandoff
		)
			runtimeAuthorizationDenied();
		const result = await abortable(
			this.options.executeBrowserHandoff(request, claims, signal),
			signal,
		);
		return RuntimeBrowserHandoffResponseV3Schema.parse({
			schemaVersion: 3,
			hostSessionRef: request.hostSessionRef,
			executionId: request.executionId,
			outcome: "accepted",
			...result,
		});
	}

	async browserSideEffect(
		value: RuntimeBrowserSideEffectConfirmationRequestV3,
		verification: unknown,
		signal: AbortSignal,
	): Promise<RuntimeBrowserSideEffectConfirmationResponseV3> {
		this.assertOpen();
		const request = parseRequest(
			RuntimeBrowserSideEffectConfirmationRequestV3Schema,
			value,
		);
		const claims = this.validate(request, "browser.side_effect", verification);
		if (
			claims.purpose !== "control" ||
			claims.reason !== "browser_side_effect" ||
			!this.options.executeBrowserSideEffect
		)
			runtimeAuthorizationDenied();
		const result = await abortable(
			this.options.executeBrowserSideEffect(request, claims, signal),
			signal,
		);
		return RuntimeBrowserSideEffectConfirmationResponseV3Schema.parse({
			schemaVersion: 3,
			hostSessionRef: request.hostSessionRef,
			executionId: request.executionId,
			actionId: request.binding.actionId,
			operationRef: request.binding.operationRef,
			attemptRef: request.binding.attemptRef,
			outcome: "accepted",
			...result,
		});
	}

	async submitTurn(value: RuntimeSubmitTurnRequestV3, verification: unknown) {
		this.assertOpen();
		const request = parseRequest(RuntimeSubmitTurnRequestV3Schema, value);
		const claims = this.validate(request, "turn.submit", verification);
		const response = await this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				this.validate(request, "turn.submit", verification);
				const prepared = await this.options.store.prepareOperation({
					authorization: claims,
					now: this.options.grantValidation.now ?? Date.now,
					requestedHostSessionRef: request.hostSessionRef ?? undefined,
					binding: request,
					operationId: request.executionId,
					kind: "submit-turn",
					scope: `execution:${request.executionId}`,
					deliveryFence: request.operation.deliveryFence,
					requestDigest: requestDigest({
						kind: "submit-turn",
						agentId: request.agentId,
						conversationId: request.conversationId,
						executionId: request.executionId,
						turnId: request.turnId,
						sessionGeneration: request.sessionGeneration,
						input: request.input,
						...(request.selection ? { selection: request.selection } : {}),
					}),
					command: (nativeSessionRef) => {
						const command = {
							kind: "submit-turn" as const,
							operationId: request.executionId,
							agentId: request.agentId,
							conversationId: request.conversationId,
							executionId: request.executionId,
							turnId: request.turnId,
							sessionGeneration: request.sessionGeneration,
							...(nativeSessionRef ? { nativeSessionRef } : {}),
							input: request.input,
						};
						return request.selection
							? {
									schemaVersion: 2 as const,
									...command,
									selection: request.selection,
								}
							: { schemaVersion: 1 as const, ...command };
					},
				});
				const response = await this.options.dispatch(
					prepared.session.hostSessionRef,
					prepared.operation,
				);
				return { ...response, schemaVersion: 3 as const };
			},
		);
		return response;
	}

	async supplement(value: RuntimeSupplementRequestV3, verification: unknown) {
		this.assertOpen();
		const request = parseRequest(RuntimeSupplementRequestV3Schema, value);
		const claims = this.validate(request, "turn.supplement", verification);
		const response = await this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				this.validate(request, "turn.supplement", verification);
				const prepared = await this.options.store.prepareOperation({
					authorization: claims,
					now: this.options.grantValidation.now ?? Date.now,
					requestedHostSessionRef: request.hostSessionRef,
					binding: request,
					operationId: request.operation.id,
					kind: "supplement",
					scope: `message:${request.operation.id}`,
					deliveryFence: request.operation.deliveryFence,
					executionDeliveryFence: request.operation.executionDeliveryFence,
					requestDigest: requestDigest({
						kind: "supplement",
						agentId: request.agentId,
						conversationId: request.conversationId,
						executionId: request.executionId,
						turnId: request.turnId,
						sessionGeneration: request.sessionGeneration,
						messageId: request.operation.id,
						input: request.input,
					}),
					command: (nativeSessionRef) => ({
						schemaVersion: 1,
						kind: "supplement",
						operationId: request.operation.id,
						agentId: request.agentId,
						conversationId: request.conversationId,
						executionId: request.executionId,
						turnId: request.turnId,
						sessionGeneration: request.sessionGeneration,
						nativeSessionRef:
							nativeSessionRef ?? nativeRequired("supplement:unbound"),
						input: request.input,
					}),
				});
				return {
					...(await this.options.dispatch(
						prepared.session.hostSessionRef,
						prepared.operation,
					)),
					schemaVersion: 3 as const,
				};
			},
		);
		return response;
	}

	async stop(
		value: RuntimeStopRequestV3,
		verification: unknown,
		received?: RuntimeControlMarkV1,
	) {
		this.assertOpen();
		const observer = this.options.controlObserver;
		const mark = received ?? observer?.mark();
		let request: RuntimeStopRequestV3;
		let claims: RuntimeExecutionGrantClaimsV2;
		try {
			request = parseRequest(RuntimeStopRequestV3Schema, value);
			claims = this.validate(request, "turn.stop", verification);
		} catch (error) {
			// An unverified request contributes no identifiers to the record.
			observer?.emit({
				stage: "control_received",
				outcome: "rejected",
				reason: runtimeControlRejectionReasonV1(error),
				...(mark ? { mark, atMark: true } : {}),
			});
			throw error;
		}
		const binding = controlBindingV1(request, claims);
		const observed = (
			stage:
				| "control_received"
				| "control_validated"
				| "latch_commit_confirmed"
				| "original_result_read",
			error?: unknown,
		) =>
			observer?.emit({
				stage,
				outcome: error === undefined ? "observed" : "rejected",
				...(error === undefined
					? {}
					: { reason: runtimeControlRejectionReasonV1(error) }),
				binding,
				...(mark ? { mark, atMark: stage === "control_received" } : {}),
			});
		observed("control_received");
		const key = this.options.store.sessionQueueKey(request);
		const recoveryGenerationKey = JSON.stringify([
			key,
			request.sessionGeneration,
			request.executionId,
		]);
		await this.options.serialize(key, async () => {
			this.assertOpen();
			try {
				this.validate(request, "turn.stop", verification);
				await this.options.store.authorizeRequestV3(
					claims,
					"query",
					this.options.grantValidation.now ?? Date.now,
				);
			} catch (error) {
				observed("control_validated", error);
				throw error;
			}
			observed("control_validated");
			this.closedRecoveryGenerations.add(recoveryGenerationKey);
		});
		await this.abortRecovery(key, recoveryGenerationKey);
		try {
			const response = await this.options.serialize(
				this.options.store.sessionQueueKey(request),
				async () => {
					this.assertOpen();
					this.validate(request, "turn.stop", verification);
					let prepared: Awaited<
						ReturnType<FileRuntimeStore["prepareOperation"]>
					>;
					try {
						prepared = await this.options.store.prepareOperation({
							authorization: claims,
							now: this.options.grantValidation.now ?? Date.now,
							requestedHostSessionRef: request.hostSessionRef,
							binding: request,
							operationId: request.operation.id,
							kind: "stop",
							scope: `stop:${request.operation.id}`,
							deliveryFence: request.operation.deliveryFence,
							executionDeliveryFence: request.operation.executionDeliveryFence,
							requestDigest: requestDigest({
								kind: "stop",
								agentId: request.agentId,
								conversationId: request.conversationId,
								executionId: request.executionId,
								turnId: request.turnId,
								sessionGeneration: request.sessionGeneration,
								stopRequestId: request.operation.id,
							}),
							command: (nativeSessionRef) => ({
								schemaVersion: 1,
								kind: "stop",
								operationId: request.operation.id,
								agentId: request.agentId,
								conversationId: request.conversationId,
								executionId: request.executionId,
								turnId: request.turnId,
								sessionGeneration: request.sessionGeneration,
								nativeSessionRef:
									nativeSessionRef ?? nativeRequired("stop:unbound"),
							}),
						});
					} catch (error) {
						observed("latch_commit_confirmed", error);
						throw error;
					}
					// The store update above returns only after its durable commit; a
					// resolved stop is a confirmed replay with no second latch time.
					observed(
						prepared.operation.state === "resolved"
							? "original_result_read"
							: "latch_commit_confirmed",
					);
					const response = await withRuntimeControlObservationV1(
						observer && mark ? { observer, binding, mark } : undefined,
						() =>
							this.options.dispatch(
								prepared.session.hostSessionRef,
								prepared.operation,
								true,
								{
									executorStopAuthorization: {
										fence: prepared.operation.deliveryFence,
										expiresAt: claims.expiresAt,
									},
								},
							),
					);
					if (
						this.options.checkpoint &&
						response.result.outcome === "accepted" &&
						["completed", "failed", "cancelled"].includes(
							response.result.status,
						)
					) {
						const original = prepared.session.operations[request.executionId];
						const terminal =
							original?.requiredCheckpointSequence !== undefined
								? await this.options.dispatch(
										prepared.session.hostSessionRef,
										original,
										false,
									)
								: undefined;
						if (
							terminal?.result.outcome !== "accepted" ||
							terminal.result.status !== response.result.status
						)
							throw new RuntimeHostError(
								"WORKSPACE_CHECKPOINT_PENDING",
								"Workspace checkpoint is unavailable",
								503,
								true,
							);
					}
					return { ...response, schemaVersion: 3 as const };
				},
			);
			if (
				response.result.outcome !== "accepted" ||
				["completed", "failed", "cancelled"].includes(response.result.status)
			)
				this.closedRecoveryGenerations.delete(recoveryGenerationKey);
			return response;
		} catch (error) {
			this.closedRecoveryGenerations.delete(recoveryGenerationKey);
			throw error;
		}
	}

	async recoverStatus(
		value: RuntimeStatusRequestV3,
		verification: unknown,
		signal?: AbortSignal,
		supportsNativeCommandRefusal = true,
	): Promise<RuntimeStatusResponseV3> {
		this.assertOpen();
		const request = parseRequest(RuntimeStatusRequestV3Schema, value);
		const claims = this.validate(request, "session.status", verification);

		const recovered = await this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				this.validate(request, "session.status", verification);
				let verifiedCheckpointBinding = false;
				if (this.options.checkpoint) {
					const checkpoint = this.options.checkpoint;
					checkpoint.assertBinding(request);
					const original = this.options.store.checkpointOperationV1(claims);
					if (
						original &&
						(original.turnId !== request.turnId ||
							original.requestDigest !== request.originalOperationDigest)
					)
						runtimeAuthorizationDenied();
					const latchControl =
						claims.purpose === "control" &&
						(claims.reason === "stop" ||
							claims.reason === "authorization_revoked");
					const legacyLatch =
						request.requiredCheckpointSequence === undefined && latchControl;
					if (request.requiredCheckpointSequence === undefined && !legacyLatch)
						runtimeAuthorizationDenied();
					const expected = legacyLatch
						? original?.requiredCheckpointSequence
						: request.requiredCheckpointSequence;
					if (
						!original ||
						expected === undefined ||
						(checkpoint.sequence < expected &&
							!checkpoint.hasLocalRound?.(request.executionId, expected)) ||
						original.requiredCheckpointSequence !== expected
					) {
						if (latchControl)
							await this.options.store.latchMissingWorkspaceCheckpointV1(
								claims,
								this.options.grantValidation.now ?? Date.now,
							);
						// Older signed latch requests retain the old response contract.
						if (legacyLatch)
							throw new RuntimeHostError(
								"RUNTIME_ACCEPTANCE_UNKNOWN",
								"Runtime command acceptance could not be confirmed",
								503,
								true,
							);
						return {
							missing: {
								schemaVersion: 3 as const,
								hostSessionRef: request.hostSessionRef,
								executionId: request.executionId,
								outcome: "evidence_missing" as const,
								restoredCheckpointSequence: checkpoint.sequence,
							},
						};
					}
					// The restored Store proved the original session and exact
					// operation. A lost acceptance reply leaves the caller's ref empty.
					verifiedCheckpointBinding =
						claims.purpose === "business" || latchControl;
				}
				if (
					!request.hostSessionRef &&
					!verifiedCheckpointBinding &&
					!(claims.purpose === "control" && claims.reason === "recovery")
				)
					nativeRequired("assertOpen:unbound");
				return this.options.store.recoverOperationV3(
					claims,
					request.originalOperationDigest,
					this.options.grantValidation.now ?? Date.now,
				);
			},
		);
		if ("missing" in recovered) return recovered.missing;
		const { session, found } = recovered;
		if (!found)
			return {
				schemaVersion: 3,
				hostSessionRef: session.hostSessionRef,
				executionId: request.executionId,
				outcome: "not_found",
			};
		const operation = session.operations[request.executionId];
		if (!operation) invalidDriver();
		// #3373：Host 已核实本次 Turn 在原生提交点之前未提交，没有可核实的原生执行。按未投递
		// 报告，Worker 据此退回投递前状态，以更高 fence 与新 Grant 重新投递同一操作。
		if (
			operation.state === "resolved" &&
			isRuntimeTurnNotSubmittedResult(operation.result)
		)
			return {
				schemaVersion: 3,
				hostSessionRef: session.hostSessionRef,
				executionId: request.executionId,
				outcome: "not_found",
			};
		// Lookup may retrieve a receipt but may never submit missing work under control authority.
		let response: Awaited<ReturnType<Options["dispatch"]>>;
		try {
			this.assertOpen();
			response = await abortable(
				this.options.serialize(
					this.options.store.sessionQueueKey(request),
					async () => {
						this.assertOpen();
						signal?.throwIfAborted();
						this.validate(request, "session.status", verification);
						this.options.store.checkRequestV3({
							...claims,
							hostSessionRef: session.hostSessionRef,
						});
						return this.options.dispatch(
							session.hostSessionRef,
							operation,
							false,
						);
					},
				),
				signal ?? this.lifetime.signal,
			);
		} catch (error) {
			if (
				error instanceof RuntimeHostError &&
				error.driverFailureKind === "session_recovery_failed"
			) {
				// The original submit receipt may have been lost. Return only the
				// authenticated durable mapping so its generation can still be isolated.
				return {
					schemaVersion: 3,
					hostSessionRef: session.hostSessionRef,
					executionId: request.executionId,
					outcome: "recovery_failed",
					code: "RUNTIME_SESSION_RECOVERY_FAILED",
				};
			}
			throw error;
		}
		const status =
			response.result.outcome === "accepted"
				? response.result.status
				: "unknown";
		const current = this.options.store.checkRequestV3({
			...claims,
			hostSessionRef: session.hostSessionRef,
		});
		await this.recoverEvidence(request, claims, verification, current, signal);
		// A legacy Worker records found/unknown as proof that this command was submitted.
		if (
			!supportsNativeCommandRefusal &&
			operation.command.kind === "native-command" &&
			operation.command.schemaVersion === 2 &&
			status === "unknown" &&
			response.result.outcome !== "busy" &&
			current.operations[request.executionId]?.result?.outcome !== "accepted"
		)
			throw new RuntimeHostError(
				"RUNTIME_ACCEPTANCE_UNKNOWN",
				"Runtime command acceptance could not be confirmed",
				503,
				true,
			);

		return {
			schemaVersion: 3,
			hostSessionRef: session.hostSessionRef,
			executionId: request.executionId,
			outcome: "found",
			status,
			...(response.result.outcome === "busy"
				? { operationOutcome: "busy" as const }
				: {}),
		};
	}

	async readOriginalBinding(
		value: RuntimeStatusRequestV3,
		verification: unknown,
	): Promise<RuntimeOriginalBindingResponseV3> {
		this.assertOpen();
		const request = parseRequest(RuntimeStatusRequestV3Schema, value);
		if (
			this.validate(request, "session.status", verification).purpose !==
			"control"
		)
			runtimeAuthorizationDenied();
		return this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				const claims = this.validate(request, "session.status", verification);
				if (claims.purpose !== "control") runtimeAuthorizationDenied();
				const hostSessionRef = this.options.store.readAcceptedOriginalBindingV4(
					request,
					claims,
				);
				return {
					schemaVersion: 3,
					executionId: request.executionId,
					outcome: "binding_found",
					hostSessionRef,
				};
			},
		);
	}

	async cancelGeneration(
		value: RuntimeGenerationCancelRequestV3,
		verification: unknown,
	) {
		this.assertOpen();
		const request = parseRequest(RuntimeGenerationCancelRequestV3Schema, value);
		const claims = this.validate(request, "generation.cancel", verification);
		const recoveryKey = this.options.store.sessionQueueKey(request);
		const recoveryGenerationKey = JSON.stringify([
			recoveryKey,
			request.sessionGeneration,
			request.executionId,
		]);
		await this.options.serialize(recoveryKey, async () => {
			this.assertOpen();
			this.validate(request, "generation.cancel", verification);
			await this.options.store.authorizeRequestV3(
				claims,
				"generation-cancel",
				this.options.grantValidation.now ?? Date.now,
			);
			// Close the in-memory generation before aborting existing guards. This
			// serialized latch prevents a new recovery from registering in the gap.
			this.closedRecoveryGenerations.add(recoveryGenerationKey);
		});
		await this.abortRecovery(recoveryKey, recoveryGenerationKey);
		let barrierActivated = false;
		try {
			const response = await this.options.serialize(
				this.options.store.sessionQueueKey(request),
				async () => {
					this.assertOpen();
					this.validate(request, "generation.cancel", verification);
					const prepared = await this.options.store.prepareOperation({
						authorization: claims,
						now: this.options.grantValidation.now ?? Date.now,
						requestedHostSessionRef: request.hostSessionRef,
						binding: request,
						operationId: request.operation.id,
						kind: "generation-cancel",
						scope: `generation:${request.sessionGeneration}`,
						deliveryFence: request.operation.deliveryFence,
						executionDeliveryFence: request.operation.executionDeliveryFence,
						requestDigest: requestDigest({
							kind: "generation-cancel",
							agentId: request.agentId,
							conversationId: request.conversationId,
							executionId: request.executionId,
							turnId: request.turnId,
							sessionGeneration: request.sessionGeneration,
							tombstoneId: request.operation.id,
						}),
						command: (nativeSessionRef) => ({
							schemaVersion: 1,
							kind: "generation-cancel",
							operationId: request.operation.id,
							agentId: request.agentId,
							conversationId: request.conversationId,
							executionId: request.executionId,
							turnId: request.turnId,
							sessionGeneration: request.sessionGeneration,
							nativeSessionRef:
								nativeSessionRef ?? nativeRequired("cancelGeneration:unbound"),
						}),
					});
					await this.options.store.activateGenerationBarrier(
						request.hostSessionRef,
						request,
						request.operation.id,
					);
					barrierActivated = true;
					const response = await this.options.dispatch(
						prepared.session.hostSessionRef,
						prepared.operation,
					);
					if (
						response.result.outcome === "accepted" &&
						["completed", "failed", "cancelled"].includes(
							response.result.status,
						)
					)
						await this.options.store.confirmGenerationBarrier(
							request.hostSessionRef,
							request.operation.id,
						);
					return { ...response, schemaVersion: 3 as const };
				},
			);
			if (barrierActivated)
				this.closedRecoveryGenerations.delete(recoveryGenerationKey);
			return response;
		} catch (error) {
			// Preparation or barrier activation may fail before the durable barrier
			// exists. In that case leave the generation recoverable for a retry.
			if (!barrierActivated)
				this.closedRecoveryGenerations.delete(recoveryGenerationKey);
			throw error;
		}
	}

	async renewAuthorization(
		value: RuntimeAuthorizationRenewRequestV3,
		verification: unknown,
	) {
		this.assertOpen();
		const request = parseRequest(
			RuntimeAuthorizationRenewRequestV3Schema,
			value,
		);
		const claims = this.validate(request, "execution.renew", verification);
		const { authority } = await this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				this.validate(request, "execution.renew", verification);
				return this.options.store.authorizeRequestV3(
					claims,
					"renew",
					this.options.grantValidation.now ?? Date.now,
				);
			},
		);
		return {
			schemaVersion: 3 as const,
			executionId: request.executionId,
			expiresAt: authority.expiresAt,
		};
	}

	async acknowledgeEvents(
		value: RuntimeEventAckRequestV3,
		verification: unknown,
	) {
		this.assertOpen();
		const request = parseRequest(RuntimeEventAckRequestV3Schema, value);
		const claims = this.validate(request, "events.ack", verification);
		return this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				this.validate(request, "events.ack", verification);
				await this.options.store.authorizeRequestV3(
					claims,
					"query",
					this.options.grantValidation.now ?? Date.now,
				);
				const session = this.options.store.checkAcknowledgableCursor(
					claims,
					request.confirmedCursor,
				);
				// Persist the Host watermark before asking the Driver to compact. A
				// Driver failure can be retried from durable state; the reverse order
				// could compact an event whose Host acknowledgement then fails.
				await this.options.store.acknowledgeCursor(
					claims,
					request.confirmedCursor,
					this.options.grantValidation.now ?? Date.now,
				);
				// The durable write can outlive the grant. Re-authorize immediately
				// before the Driver call so an expired grant cannot trigger compaction.
				await this.options.store.authorizeRequestV3(
					claims,
					"query",
					this.options.grantValidation.now ?? Date.now,
				);
				await this.options.driver.acknowledgeEvents?.(
					session.nativeSessionRef ??
						nativeRequired(
							`acknowledgeEventsV3:${nativeSessionStateCategory(session)}`,
						),
					request.executionId,
					request.confirmedCursor,
				);
				return {
					schemaVersion: 3 as const,
					executionId: request.executionId,
					confirmedCursor: request.confirmedCursor,
				};
			},
		);
	}

	async streamEvents(
		value: RuntimeEventPersistRequestV3,
		verification: unknown,
		signal?: AbortSignal,
	) {
		this.assertOpen();
		const request = parseRequest(RuntimeEventPersistRequestV3Schema, value);
		const claims = this.validate(request, "events.persist", verification);
		const { session } = await this.options.serialize(
			this.options.store.sessionQueueKey(request),
			async () => {
				this.assertOpen();
				this.validate(request, "events.persist", verification);
				return this.options.store.authorizeRequestV3(
					claims,
					"query",
					this.options.grantValidation.now ?? Date.now,
				);
			},
		);
		const controller = new AbortController();
		const bounded = AbortSignal.any([
			controller.signal,
			this.lifetime.signal,
			...(signal ? [signal] : []),
		]);
		const expires = () =>
			controller.abort(
				new RuntimeHostError(
					"RUNTIME_GRANT_EXPIRED",
					"Runtime authorization expired",
					403,
				),
			);
		const timer = setTimeout(
			expires,
			Math.max(
				0,
				claims.expiresAt - (this.options.grantValidation.now ?? Date.now)(),
			),
		);
		timer.unref();
		let events: AsyncIterable<unknown>;
		try {
			this.assertOpen();
			bounded.throwIfAborted();
			await this.recoverEvidence(
				request,
				claims,
				verification,
				session,
				bounded,
				true,
			);
			const subscription = this.options.driver.subscribeEvents(
				session.nativeSessionRef ??
					nativeRequired(
						`streamEventsV3:${nativeSessionStateCategory(session)}`,
					),
				request.executionId,
				request.afterCursor ?? undefined,
				bounded,
			);
			try {
				events = await abortable(subscription, bounded);
			} catch (error) {
				// If cancellation wins while the Driver is still constructing its
				// iterable, close that late iterable as soon as it arrives. This
				// prevents a subscription created after grant expiry from leaking
				// listeners or native resources past the HTTP request lifetime.
				void subscription
					.then((late) => late[Symbol.asyncIterator]().return?.())
					.catch(() => undefined);
				throw error;
			}
		} catch (error) {
			clearTimeout(timer);
			throw error;
		}
		const options = this.options;
		let cleaned = false;
		let onAbort: (() => void) | undefined;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			clearTimeout(timer);
			if (onAbort) bounded.removeEventListener("abort", onAbort);
			controller.abort();
		};
		const validate = () => {
			this.assertOpen();
			this.validate(request, "events.persist", verification);
		};
		const generator = (async function* () {
			const iterator = events[Symbol.asyncIterator]();
			let rejectAborted: ((reason?: unknown) => void) | undefined;
			const aborted = new Promise<never>((_resolve, reject) => {
				rejectAborted = reject;
			});
			const abortListener = () => rejectAborted?.(bounded.reason);
			onAbort = abortListener;
			bounded.addEventListener("abort", abortListener, { once: true });
			try {
				while (true) {
					bounded.throwIfAborted();
					const next = await Promise.race([iterator.next(), aborted]);
					if (next.done) return;
					validate();
					options.store.checkRequestV3(claims);
					const parsed = RuntimeEventSchema.safeParse(next.value);
					if (
						!parsed.success ||
						parsed.data.executionId !== request.executionId
					)
						invalidDriver();
					validate();
					options.store.checkRequestV3(claims);
					bounded.throwIfAborted();
					validate();
					options.store.checkRequestV3(claims);
					bounded.throwIfAborted();
					await options.store.recordDeliveredCursor(
						claims,
						parsed.data.cursor,
						options.grantValidation.now ?? Date.now,
					);
					validate();
					options.store.checkRequestV3(claims);
					yield parsed.data;
				}
			} finally {
				cleanup();
				// A Driver that ignores abort cannot hold an expired HTTP stream open.
				void Promise.resolve(iterator.return?.()).catch(() => undefined);
			}
		})();
		const iterator = generator[Symbol.asyncIterator]();
		return {
			[Symbol.asyncIterator]() {
				return {
					next: (...args: [] | [unknown]) => iterator.next(...(args as [])),
					return: async (value?: unknown) => {
						cleanup();
						void value;
						return iterator.return?.();
					},
					throw: async (reason?: unknown) => {
						cleanup();
						return iterator.throw?.(reason);
					},
				};
			},
		};
	}
}
