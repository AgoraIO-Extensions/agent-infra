import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { MessagesToolUse } from "./claude-messages-stream.js";
import type { PaseoConnectionToolCall } from "./paseo-connection-stdio.js";
import type { PaseoConnectionToolExecution } from "./paseo-connection-tool.js";
import type { ProviderTemplate } from "./provider-registry.js";

export type PaseoCompletedModelToolUse = {
	readonly operationRef: string;
	readonly attemptRef: string;
	readonly calls: readonly MessagesToolUse[];
};

type NativeTool = MessagesToolUse & {
	readonly turnId: string;
	readonly epoch: string;
};

function unknown(): never {
	throw new Error("RUNTIME_PASEO_CONNECTION_TURN_UNPROVEN");
}

/** One original execution and one relay instance. Neither observation grants business authority. */
export function openPaseoConnectionTurn(options: {
	provider: ProviderTemplate;
	alias: string;
	nativeName: string;
	modelName?: string;
	signal: AbortSignal;
	execution: Omit<PaseoConnectionToolExecution, "parentOperationRef">;
}) {
	const changed = new EventTarget();
	const stop = new AbortController();
	const signal = AbortSignal.any([options.signal, stop.signal]);
	const update = () => changed.dispatchEvent(new Event("change"));
	let model:
		| (PaseoCompletedModelToolUse & { call: MessagesToolUse })
		| undefined;
	let native: NativeTool | undefined;
	let peer: string | undefined;
	let claimed = false;
	let requested = false;
	let permission: string | undefined;
	let permitted = false;
	let boundTurn: { turnId: string; epoch: string } | undefined;
	const assertCurrent = () => {
		signal.throwIfAborted();
		options.execution.assertCurrent();
	};
	const block = () => {
		if (stop.signal.aborted) return;
		stop.abort();
		options.execution.block();
	};
	return {
		assertCurrent,
		block,
		finish: () => stop.abort(),
		register(instance: string) {
			assertCurrent();
			if (peer) {
				block();
				unknown();
			}
			peer = instance;
		},
		modelCompleted(value: PaseoCompletedModelToolUse) {
			if (signal.aborted) return;
			if (!value.calls.length) return;
			const call = value.calls[0];
			if (
				model ||
				claimed ||
				!call ||
				value.calls.length !== 1 ||
				call.name !== (options.modelName ?? options.nativeName) ||
				!isDeepStrictEqual(call.arguments, {})
			) {
				block();
				return;
			}
			model = { ...value, call };
			update();
		},
		observeTimeline(
			turn: { turnId: string; epoch: string },
			tools: readonly NativeTool[],
		) {
			if (signal.aborted) return;
			boundTurn ??= turn;
			if (!isDeepStrictEqual(boundTurn, turn) || tools.length > 1) {
				block();
				return;
			}
			const call = tools[0];
			if (!call) return;
			if (
				!call.id ||
				call.name !== options.nativeName ||
				!isDeepStrictEqual(call.arguments, {}) ||
				call.turnId !== turn.turnId ||
				call.epoch !== turn.epoch ||
				(native && !isDeepStrictEqual(native, call))
			) {
				block();
				return;
			}
			native = call;
			update();
		},
		approvePermission(requestId: string, callId: string, name: string) {
			assertCurrent();
			if (
				options.provider !== "opencode" ||
				!boundTurn ||
				!model ||
				model.call.id !== callId ||
				name !== options.nativeName ||
				!requestId ||
				(permission && permission !== requestId)
			) {
				block();
				unknown();
			}
			if (permission) return false;
			permission = requestId;
			return true;
		},
		permissionAccepted(requestId: string) {
			assertCurrent();
			if (!permission || permission !== requestId || permitted) {
				block();
				unknown();
			}
			permitted = true;
			update();
		},
		async claim(
			instance: string,
			request: PaseoConnectionToolCall,
			requestSignal: AbortSignal,
		) {
			const active = AbortSignal.any([signal, requestSignal]);
			try {
				assertCurrent();
				if (
					!peer ||
					instance !== peer ||
					claimed ||
					request.name !== options.alias ||
					!isDeepStrictEqual(request.arguments, {})
				)
					unknown();
				if (requested) unknown();
				requested = true;
				while (
					!model ||
					!native ||
					(options.provider === "opencode" && !permitted)
				) {
					await once(changed, "change", { signal: active });
				}
				active.throwIfAborted();
				assertCurrent();
				if (
					claimed ||
					model.call.id !== native.id ||
					(options.provider === "codex" &&
						request.metadata?.callId !== native.id) ||
					(options.provider === "claude" &&
						request.metadata?.["claudecode/toolUseId"] !== native.id)
				)
					unknown();
				claimed = true;
				return {
					...options.execution,
					parentOperationRef: model.operationRef,
					assertCurrent,
					block,
				};
			} catch (error) {
				block();
				throw error;
			}
		},
	};
}
