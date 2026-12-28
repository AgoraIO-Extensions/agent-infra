import { randomUUID } from "node:crypto";
import {
	type RuntimeSubmitTurnRequestV4,
	RuntimeAuthorizationRenewRequestV3Schema,
	RuntimeAuthorizationRenewResponseV3Schema,
} from "../../packages/contracts/src/runtime/index.ts";
import { createWorkerRuntimeGrantSignerV2, runtimeGrantLifetimeMs } from "../../apps/platform-worker/src/runtime-grant-signer.ts";

/** One bounded renewal attempt; the caller owns the event-read loop and abort lifetime. */
export function createTemplateExecutionRenewal(options: {
	request: RuntimeSubmitTurnRequestV4;
	hostSessionRef: string;
	authorizationRecordId: string;
	initialExpiresAt: number;
	trialExpiresAt?: number;
	signing: Parameters<typeof createWorkerRuntimeGrantSignerV2>[0];
	signal: AbortSignal;
	waitForHostGrant: (grant: { token: string }, signal: AbortSignal) => Promise<void>;
	post: (path: string, body: unknown, signal: AbortSignal, sendBefore?: number) => Promise<unknown>;
	timeoutMs?: number;
}) {
	const now = options.signing.now ?? Date.now;
	const sign = createWorkerRuntimeGrantSignerV2(options.signing);
	const request = structuredClone(options.request);
	const timeoutMs = options.timeoutMs ?? 10_000;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000)
		throw new TypeError("Template execution renewal timeout is invalid");
	let expiresAt = options.initialExpiresAt;
	let replayDue = false;
	return async (afterReplay = false) => {
		options.signal.throwIfAborted();
		const current = now();
		if (current < expiresAt - 15_000) return;
		if (afterReplay) {
			if (current >= expiresAt) throw new Error("TEMPLATE_EXECUTION_RENEWAL_INVALID");
			// Issuance only limits continuation. Never renew past it, or
			// infer admission from it. Existing event reads keep their own right.
			if (!Number.isSafeInteger(options.trialExpiresAt) || current + runtimeGrantLifetimeMs > options.trialExpiresAt!) return;
			// A snapshot may precede finalization in the same read. Give the
			// next scheduled signed read priority once per due period. Waiting
			// for empty pages would starve a continuously streaming execution.
			if (!replayDue) {
				replayDue = true;
				return;
			}
		}
		const unsigned = {
			schemaVersion: 3 as const, requestId: randomUUID(), traceId: request.traceId,
			principal: request.principal, channelId: request.channelId, agentId: request.agentId,
			conversationId: request.conversationId, executionId: request.executionId, turnId: request.turnId,
			sessionGeneration: request.sessionGeneration, hostSessionRef: options.hostSessionRef,
			operation: request.operation,
		};
		// Use the same clock sample for the bound and the fixed-lifetime grant.
		const issue = afterReplay ? createWorkerRuntimeGrantSignerV2({ ...options.signing, now: () => current }) : sign;
		const grant = issue(unsigned, { purpose: "business", authorizationRecordId: options.authorizationRecordId }, "execution.renew");
		const body = RuntimeAuthorizationRenewRequestV3Schema.parse({ ...unsigned, grant });
		const timeoutController = new AbortController();
		const renewalSignal = AbortSignal.any([options.signal, timeoutController.signal]);
		const timer = setTimeout(() => timeoutController.abort(new Error("TEMPLATE_EXECUTION_RENEWAL_TIMEOUT")), timeoutMs);
		let abort: (() => void) | undefined;
		try {
			await Promise.race([
				(async () => {
					await options.waitForHostGrant(grant, renewalSignal);
					renewalSignal.throwIfAborted();
					const renewed = RuntimeAuthorizationRenewResponseV3Schema.parse(await options.post("/internal/runtime/v3/authorizations/renew", body, renewalSignal,
						afterReplay ? expiresAt : undefined));
					renewalSignal.throwIfAborted();
					if (renewed.executionId !== request.executionId || renewed.expiresAt <= now() || renewed.expiresAt > now() + runtimeGrantLifetimeMs ||
						(afterReplay && renewed.expiresAt > options.trialExpiresAt!)) throw new Error("TEMPLATE_EXECUTION_RENEWAL_INVALID");
					expiresAt = renewed.expiresAt;
					replayDue = false;
				})(),
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(renewalSignal.reason);
					renewalSignal.addEventListener("abort", abort, { once: true });
					if (renewalSignal.aborted) abort();
				}),
			]);
		} finally {
			clearTimeout(timer);
			if (abort) renewalSignal.removeEventListener("abort", abort);
		}
	};
}
