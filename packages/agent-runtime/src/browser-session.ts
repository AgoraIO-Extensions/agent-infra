import type {
	BrowserCapabilityAvailableV1,
	BrowserHandoffPageInputV1,
	BrowserHandoffPageViewV1,
} from "@agent-infra/contracts/runtime";
import type { BrowserContext } from "playwright-core";
import {
	type BrowserContextBindingV1,
	type BrowserContextManagerSnapshotV1,
	type BrowserContextManagerV1,
	createChromiumBrowserContextManagerV1,
} from "./browser-context.js";
import { createBrowserHandoffPageV1 } from "./browser-handoff-page.js";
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
import { assertAllowedUrl, normalizeOrigin } from "./browser-origin.js";

export type BrowserSessionControllerV1 = Readonly<{
	start(): Promise<BrowserContextManagerSnapshotV1>;
	currentPage?(): BrowserPageReferenceV1 | undefined;
	handoffPage?(
		input: BrowserHandoffPageInputV1,
		revalidate: () => void,
	): Promise<BrowserHandoffPageViewV1>;
	clearHandoffFrame?(): void;
	assertFileExportAllowed?(page: BrowserPageReferenceV1): void;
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
	readonly browserExpiresAt?: () => number | undefined;
	readonly manager: BrowserContextManagerV1;
	readonly binding: BrowserContextBindingV1;
	readonly capability: BrowserCapabilityAvailableV1;
	readonly controlledFixture?: BrowserControlledFixtureV1;
	readonly assertReleaseCurrent?: () => void;
	readonly readOnlyWeb?: true;
}): BrowserSessionControllerV1 {
	let observe: ReturnType<typeof createBrowserObserveControllerV1> | undefined;
	let activeContext: BrowserContext | undefined;
	const operator = createBrowserHandoffPageV1();
	let lastPage: BrowserPageReferenceV1 | undefined;
	let inOperatorAction: (() => void) | undefined;
	const currentPage = () =>
		lastPage &&
		observe?.listPages().find((page) => page.pageId === lastPage?.pageId);
	const pendingCancellationIds = new Set<string>();

	async function start(): Promise<BrowserContextManagerSnapshotV1> {
		input.assertReleaseCurrent?.();
		const context = await input.manager.acquire(
			input.binding,
			input.capability,
		);
		if (activeContext !== context) {
			observe = createBrowserObserveControllerV1({
				browserExpiresAt: input.browserExpiresAt,
				context,
				capability: () => {
					input.assertReleaseCurrent?.();
					return input.capability;
				},
				redact: operator.redact,
				controlledFixture: input.controlledFixture,
				readOnlyWeb: input.readOnlyWeb,
				authorizeOperatorRequest(page, url) {
					if (
						!inOperatorAction ||
						!lastPage ||
						page !== observe?.activePage(lastPage.pageId) ||
						new URL(url).origin !== new URL(page.url()).origin
					)
						return false;
					inOperatorAction();
					return true;
				},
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
		if (input_.command === "confirm") input.assertReleaseCurrent?.();
		observe.validateSideEffectConfirmation(input_);
		return observe.confirmSideEffect(input_);
	}

	return {
		start,
		currentPage,
		clearHandoffFrame: operator.clearFrame,
		assertFileExportAllowed(reference) {
			const page = observe?.activePage(reference.pageId);
			if (!page) throw new Error("BROWSER_PAGE_REFERENCE_STALE");
			operator.assertFileExportAllowed(page);
		},
		async handoffPage(command, revalidate) {
			const original = currentPage();
			const page = original && observe?.activePage(original.pageId);
			if (
				!page ||
				!original ||
				!input.capability.operations.includes("handoff") ||
				!input.capability.policy.allowUserHandoff
			)
				throw new Error("BROWSER_HANDOFF_UNAVAILABLE");
			const check = () => {
				revalidate();
				if (
					page.isClosed() ||
					observe?.activePage(original.pageId) !== page ||
					currentPage()?.pageId !== original.pageId
				)
					throw new Error("BROWSER_HANDOFF_PAGE_REVISION_STALE");
				assertAllowedUrl(
					page.url(),
					new Set(input.capability.policy.allowedOrigins.map(normalizeOrigin)),
				);
			};
			if (inOperatorAction) throw new Error("BROWSER_HANDOFF_BUSY");
			check();
			if (command.kind !== "view") inOperatorAction = check;
			try {
				return await operator.operate(
					page,
					() => currentPage()?.pageRevision ?? -1,
					command,
					check,
					input.capability.policy.actionTimeoutMs,
				);
			} finally {
				if (inOperatorAction === check) inOperatorAction = undefined;
			}
		},
		async navigate(url, revalidate) {
			await start();
			const controller = observe;
			if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
			lastPage = await controller.navigate(url, revalidate);
			return lastPage;
		},
		async observe(reference, revalidate) {
			await start();
			const controller = observe;
			if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
			revalidate?.();
			const observation = await controller.observe(reference);
			revalidate?.();
			return observation;
		},
		async recoverPage(recovery) {
			await start();
			const controller = observe;
			if (!controller) throw new Error("BROWSER_SESSION_UNAVAILABLE");
			lastPage = await controller.recoverPage(recovery);
			return lastPage;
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
				return controller.executeAction(request, revalidate, signal);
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
			operator.close();
			lastPage = undefined;
			await input.manager.close(input.binding);
			observe = undefined;
			activeContext = undefined;
			pendingCancellationIds.clear();
		},
		snapshot: input.manager.snapshot,
	};
}

export function createChromiumBrowserSessionControllerV1(input: {
	readonly browserExpiresAt?: () => number | undefined;
	readonly sandboxRoot: string;
	readonly binding: BrowserContextBindingV1;
	readonly capability: BrowserCapabilityAvailableV1;
	readonly controlledFixture?: BrowserControlledFixtureV1;
	readonly assertReleaseCurrent?: () => void;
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
