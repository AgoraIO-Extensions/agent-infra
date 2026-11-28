import type { BrowserCapabilityAvailableV1 } from "@agent-infra/contracts/runtime";
import type { BrowserContext } from "playwright-core";
import {
	type BrowserContextBindingV1,
	type BrowserContextManagerSnapshotV1,
	type BrowserContextManagerV1,
	createChromiumBrowserContextManagerV1,
} from "./browser-context.js";
import type {
	BrowserActionExecutionBindingV1,
	BrowserActionRecordV1,
	BrowserActionRequestV1,
	BrowserControlledFixtureV1,
	BrowserObservationV1,
	BrowserPageRecoveryInputV1,
	BrowserPageReferenceV1,
	BrowserSideEffectConfirmationInputV1,
} from "./browser-observe.js";
import { createBrowserObserveControllerV1 } from "./browser-observe.js";

export type BrowserSessionControllerV1 = Readonly<{
	start(): Promise<BrowserContextManagerSnapshotV1>;
	navigate(
		url: string,
		revalidate?: () => void,
	): Promise<BrowserPageReferenceV1>;
	observe(
		reference: BrowserPageReferenceV1,
		revalidate?: () => void,
	): Promise<BrowserObservationV1>;
	recoverPage(
		recovery: BrowserPageRecoveryInputV1,
	): Promise<BrowserPageReferenceV1>;
	act(
		request: BrowserActionRequestV1,
		signal?: AbortSignal,
		revalidate?: () => void,
	): Promise<BrowserActionRecordV1>;
	observedSideEffect?(
		page: BrowserPageReferenceV1,
		elementId: string,
		kind: string,
		key: unknown,
	): boolean;
	readAction(input: {
		readonly actionId: string;
		readonly idempotencyKey?: string;
		readonly executionBinding: BrowserActionExecutionBindingV1;
	}): BrowserActionRecordV1 | null;
	cancelAction(actionId: string): boolean;
	verifyFormReceipt?(
		receipt: import("./browser-form-submission.js").BrowserFormReceipt,
		signal: AbortSignal,
	): Promise<boolean>;
	confirmSideEffect?(
		input: BrowserSideEffectConfirmationInputV1,
	): Promise<BrowserActionRecordV1>;
	close(): Promise<void>;
	snapshot(): BrowserContextManagerSnapshotV1;
}>;

export function createBrowserSessionControllerV1(input: {
	readonly manager: BrowserContextManagerV1;
	readonly binding: BrowserContextBindingV1;
	readonly capability: BrowserCapabilityAvailableV1;
	readonly controlledFixture?: BrowserControlledFixtureV1;
	readonly readOnlyWeb?: true;
}): BrowserSessionControllerV1 {
	let observe: ReturnType<typeof createBrowserObserveControllerV1> | undefined;
	let activeContext: BrowserContext | undefined;
	const pendingCancellationIds = new Set<string>();

	async function start(): Promise<BrowserContextManagerSnapshotV1> {
		const context = await input.manager.acquire(
			input.binding,
			input.capability,
		);
		if (activeContext !== context) {
			observe = createBrowserObserveControllerV1({
				context,
				capability: input.capability,
				controlledFixture: input.controlledFixture,
				readOnlyWeb: input.readOnlyWeb,
				recoveryBinding: {
					sessionGeneration: input.binding.sessionGeneration,
					resourceFence: input.binding.resourceFence,
					workloadRevision: input.binding.workloadRevision,
					imageDigest: input.binding.imageDigest,
				},
			});
			activeContext = context;
		}
		return input.manager.snapshot();
	}
	function cancelAction(actionId: string): boolean {
		if (!actionId) return false;
		if (observe?.cancelAction(actionId)) return true;
		pendingCancellationIds.add(actionId);
		return true;
	}
	function readAction(input_: {
		readonly actionId: string;
		readonly idempotencyKey?: string;
		readonly executionBinding: BrowserActionExecutionBindingV1;
	}): BrowserActionRecordV1 | null {
		return observe?.readAction(input_) ?? null;
	}
	async function confirmSideEffect(
		input_: BrowserSideEffectConfirmationInputV1,
	): Promise<BrowserActionRecordV1> {
		if (!observe) throw new Error("BROWSER_SIDE_EFFECT_CONFIRMATION_INVALID");
		observe.validateSideEffectConfirmation(input_);
		return observe.confirmSideEffect(input_);
	}

	return {
		start,
		async navigate(url, revalidate) {
			await start();
			const controller = observe;
			if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
			return controller.navigate(url, revalidate);
		},
		async observe(reference, revalidate) {
			await start();
			const controller = observe;
			if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
			revalidate?.();
			return controller.observe(reference);
		},
		async recoverPage(recovery) {
			await start();
			const controller = observe;
			if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
			return controller.recoverPage(recovery);
		},
		async act(request, signal, revalidate) {
			const cancel = () => {
				if (request.actionId) cancelAction(request.actionId);
			};
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				signal?.throwIfAborted();
				await start();
				const controller = observe;
				if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
				if (request.actionId && pendingCancellationIds.delete(request.actionId))
					controller.cancelAction(request.actionId);
				signal?.throwIfAborted();
				return controller.executeAction(request, revalidate);
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		},
		observedSideEffect: (page, elementId, kind, key) =>
			observe?.observedSideEffect(page, elementId, kind, key) ?? true,
		readAction,
		cancelAction,
		confirmSideEffect,
		async verifyFormReceipt(receipt, signal) {
			await start();
			return !!observe && (await observe.verifyFormReceipt(receipt, signal));
		},
		async close() {
			await input.manager.close(input.binding);
			observe = undefined;
			activeContext = undefined;
			pendingCancellationIds.clear();
		},
		snapshot: input.manager.snapshot,
	};
}

export function createChromiumBrowserSessionControllerV1(input: {
	readonly sandboxRoot: string;
	readonly binding: BrowserContextBindingV1;
	readonly capability: BrowserCapabilityAvailableV1;
	readonly controlledFixture?: BrowserControlledFixtureV1;
	readonly readOnlyWeb?: true;
}): BrowserSessionControllerV1 {
	return createBrowserSessionControllerV1({
		...input,
		manager: createChromiumBrowserContextManagerV1({
			sandboxRoot: input.sandboxRoot,
			readOnlyWeb: input.readOnlyWeb,
		}),
	});
}
