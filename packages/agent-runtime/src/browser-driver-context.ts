import type { BrowserCapabilityAvailableV1 } from "@agent-infra/contracts/runtime";
import type { BrowserHandoffControllerV1 } from "./browser-handoff.js";
import type {
	BrowserActionKindV1,
	BrowserActionRecordV1,
	BrowserElementReferenceV1,
	BrowserPageReferenceV1,
} from "./browser-observe.js";
import type { BrowserSessionControllerV1 } from "./browser-session.js";
import type {
	RuntimeBrowserExecutionContextV1,
	RuntimeBrowserSideEffectConfirmationRequestV1,
	RuntimeBrowserSideEffectConfirmationResultV1,
	RuntimeBrowserToolExecutionRequestV1,
	RuntimeBrowserToolExecutionResultV1,
} from "./driver.js";

const maxContentBytes = 16_384;
const supportedInteractionKinds = new Set<BrowserActionKindV1>([
	"click",
	"fill",
	"select",
	"check",
	"uncheck",
	"press",
	"hover",
	"scroll",
	"wait",
]);

function pageReference(value: Record<string, unknown>): BrowserPageReferenceV1 {
	if (
		typeof value.pageId !== "string" ||
		!Number.isSafeInteger(value.pageRevision) ||
		(value.pageRevision as number) < 1
	)
		throw new Error("BROWSER_PAGE_REFERENCE_INVALID");
	return {
		pageId: value.pageId,
		pageRevision: value.pageRevision as number,
	};
}

function sameExecutionBinding(
	request: RuntimeBrowserToolExecutionRequestV1["binding"],
	context: Pick<
		RuntimeBrowserExecutionContextV1,
		"binding" | "capabilityVersion"
	>,
) {
	return (
		request.agentId === context.binding.agentId &&
		request.conversationId === context.binding.conversationId &&
		request.sessionGeneration === context.binding.sessionGeneration &&
		request.resourceFence === context.binding.resourceFence &&
		request.workloadRevision === context.binding.workloadRevision &&
		request.imageDigest === context.binding.imageDigest &&
		request.capabilityVersion === context.capabilityVersion
	);
}

function boundedText(value: unknown): string {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length <= maxContentBytes
		? text
		: `${text.slice(0, maxContentBytes - 1)}…`;
}

function success(
	request: RuntimeBrowserToolExecutionRequestV1,
	value: unknown,
): RuntimeBrowserToolExecutionResultV1 {
	return {
		actionId: request.actionId,
		operationRef: request.operationRef,
		attemptRef: request.attemptRef,
		binding: request.binding,
		phase: "completed",
		contentItems: [{ type: "inputText", text: boundedText(value) }],
		success: true,
	};
}

function failure(
	request: RuntimeBrowserToolExecutionRequestV1,
	error: unknown,
	signal?: AbortSignal,
): RuntimeBrowserToolExecutionResultV1 {
	if (signal?.aborted) {
		return {
			actionId: request.actionId,
			operationRef: request.operationRef,
			attemptRef: request.attemptRef,
			binding: request.binding,
			phase: "unknown",
			contentItems: [],
			success: false,
			failureCode: "BROWSER_ACTION_CANCELLED_UNCONFIRMED",
		};
	}
	const reason =
		error instanceof Error ? error.message : "BROWSER_EXECUTION_FAILED";
	return {
		actionId: request.actionId,
		operationRef: request.operationRef,
		attemptRef: request.attemptRef,
		binding: request.binding,
		phase: "failed",
		contentItems: [],
		success: false,
		failureCode: reason.slice(0, 256),
	};
}

function actionRecordSummary(record: BrowserActionRecordV1) {
	return {
		status: record.status,
		actionId: record.actionId,
		kind: record.kind,
		page: record.page,
		sideEffect: record.sideEffect,
		...(record.reasonCode ? { reasonCode: record.reasonCode } : {}),
		...(record.resultFile ? { resultFile: record.resultFile } : {}),
		...(record.artifact
			? {
					artifact: {
						descriptor: record.artifact.descriptor,
						kind: record.artifact.kind,
					},
				}
			: {}),
	};
}

function sameActionIdentity(
	request: RuntimeBrowserToolExecutionRequestV1,
	record: BrowserActionRecordV1,
): boolean {
	const binding = record.executionBinding;
	return (
		record.actionId === request.actionId &&
		record.operationRef === request.operationRef &&
		record.attemptRef === request.attemptRef &&
		binding !== undefined &&
		sameExecutionBinding(request.binding, {
			binding,
			capabilityVersion: binding.capabilityVersion,
		}) &&
		binding.executionId === request.binding.executionId
	);
}

function actionRecordResult(
	request: RuntimeBrowserToolExecutionRequestV1,
	record: BrowserActionRecordV1,
): RuntimeBrowserToolExecutionResultV1 {
	if (record.status === "completed")
		return success(request, actionRecordSummary(record));
	if (record.status === "failed" || record.status === "rejected")
		return {
			actionId: request.actionId,
			operationRef: request.operationRef,
			attemptRef: request.attemptRef,
			binding: request.binding,
			phase: "failed",
			contentItems: [],
			success: false,
			failureCode: record.reasonCode ?? "operation_failed",
			...(record.reasonCode === "BROWSER_SIDE_EFFECT_CONFIRMATION_REQUIRED" &&
			record.confirmation?.expiresAt &&
			sameActionIdentity(request, record)
				? {
						confirmation: {
							confirmationId: record.confirmation.confirmationId,
							status: "pending" as const,
							requestedAt: record.createdAt,
							expiresAt: record.confirmation.expiresAt,
							operation: record.kind,
							targetOrigin: record.confirmation.origin,
							redactedTargetSummary:
								record.kind === "upload"
									? "将选中的文件提交到当前网页表单"
									: "提交当前网页表单",
							binding: {
								...request.binding,
								subjectId: record.confirmation.subjectId,
								capabilityRevision: request.binding.capabilityVersion,
								actionId: request.actionId,
								confirmationId: record.confirmation.confirmationId,
								operationRef: request.operationRef,
								attemptRef: request.attemptRef,
							},
						},
					}
				: {}),
		};
	return {
		actionId: request.actionId,
		operationRef: request.operationRef,
		attemptRef: request.attemptRef,
		binding: request.binding,
		phase: "unknown",
		contentItems: [],
		success: false,
		failureCode: record.reasonCode ?? "recovery_unconfirmed",
	};
}

export function createBrowserSessionDriverContextV1(input: {
	readonly session: BrowserSessionControllerV1;
	readonly capability: BrowserCapabilityAvailableV1;
	readonly binding: RuntimeBrowserExecutionContextV1["binding"];
	readonly subjectId: string;
	readonly handoff?: BrowserHandoffControllerV1;
}): RuntimeBrowserExecutionContextV1 {
	if (!input.subjectId || input.capability.status !== "available")
		throw new Error("BROWSER_DRIVER_CONTEXT_INVALID");
	const bindingFor = (request: RuntimeBrowserToolExecutionRequestV1) => ({
		agentId: request.binding.agentId,
		conversationId: request.binding.conversationId,
		sessionGeneration: request.binding.sessionGeneration,
		resourceFence: request.binding.resourceFence,
		workloadRevision: request.binding.workloadRevision,
		imageDigest: request.binding.imageDigest,
	});
	const readBack = (
		request: RuntimeBrowserToolExecutionRequestV1,
	): RuntimeBrowserToolExecutionResultV1 | undefined => {
		try {
			const record = input.session.readAction({
				actionId: request.actionId,
				idempotencyKey: request.actionId,
				executionBinding: {
					...bindingFor(request),
					capabilityVersion: request.binding.capabilityVersion,
					pageRevision: request.binding.pageRevision,
					workloadRevision: request.binding.workloadRevision,
					imageDigest: request.binding.imageDigest,
					// The Session binding carries no execution id; the recovery record does.
					executionId: request.binding.executionId,
				},
			});
			if (!record || !sameActionIdentity(request, record)) return undefined;
			return actionRecordResult(request, record);
		} catch {
			return undefined;
		}
	};
	return {
		capabilityVersion: input.capability.capabilityVersion,
		binding: structuredClone(input.binding),
		...(input.handoff ? { handoff: { controller: input.handoff } } : {}),
		observedSideEffect: (request) => {
			const args = request.arguments;
			return (
				request.tool === "browser_interact" &&
				(typeof args.elementId !== "string" ||
					typeof args.kind !== "string" ||
					!input.session.observedSideEffect ||
					input.session.observedSideEffect(
						pageReference(args),
						args.elementId,
						args.kind,
						args.key,
					))
			);
		},
		executeTool: async (request, signal, revalidate, files) => {
			// The Driver binds executionId, while this request-local context binds
			// Agent/Conversation/Session and capability identity. A foreign tuple
			// must never reach the Session controller, even in a controlled adapter.
			if (
				!sameExecutionBinding(request.binding, {
					binding: input.binding,
					capabilityVersion: input.capability.capabilityVersion,
				})
			)
				throw new Error("BROWSER_DRIVER_CONTEXT_BINDING_MISMATCH");
			const cancel = () => {
				input.session.cancelAction(request.actionId);
			};
			signal.addEventListener("abort", cancel, { once: true });
			try {
				signal.throwIfAborted();
				const args = request.arguments;
				if (request.tool === "browser_navigate") {
					if (typeof args.url !== "string" || args.url.length === 0)
						throw new Error("BROWSER_NAVIGATION_URL_INVALID");
					const page = await input.session.navigate(args.url, revalidate);
					const observation = await input.session.observe(page, revalidate);
					return success(request, observation);
				}
				if (request.tool === "browser_observe") {
					return success(
						request,
						await input.session.observe(pageReference(args), revalidate),
					);
				}
				const fileAction = request.tool === "browser_files";
				if (
					fileAction &&
					(!files || !input.capability.operations.includes("files"))
				)
					throw new Error("BROWSER_CAPABILITY_FILES_UNAVAILABLE");
				if (!fileAction && request.tool !== "browser_interact")
					throw new Error("BROWSER_TOOL_UNSUPPORTED");
				const page = pageReference(args);
				const kind = args.kind as BrowserActionKindV1;
				if (fileAction) {
					if (
						!["screenshot", "upload", "download"].includes(kind) ||
						(kind === "screenshot"
							? args.elementId !== undefined
							: typeof args.elementId !== "string") ||
						(kind === "upload"
							? typeof args.attachmentRef !== "string"
							: args.attachmentRef !== undefined)
					)
						throw new Error("BROWSER_FILE_ACTION_INVALID");
				} else if (
					typeof args.elementId !== "string" ||
					!supportedInteractionKinds.has(kind)
				)
					throw new Error("BROWSER_INTERACTION_INVALID");
				const revalidateAction =
					fileAction && (kind === "download" || kind === "screenshot")
						? () => {
								revalidate?.();
								input.session.assertFileExportAllowed?.(page);
							}
						: revalidate;
				const target: BrowserElementReferenceV1 | undefined =
					typeof args.elementId === "string"
						? {
								elementId: args.elementId,
								pageId: page.pageId,
								pageRevision: page.pageRevision,
								role: "",
								name: "",
							}
						: undefined;
				const attachmentRef = args.attachmentRef;
				const record = await input.session.act(
					{
						kind,
						page,
						target,
						...(fileAction && kind === "upload" ? { sideEffect: true } : {}),
						...(fileAction &&
						kind === "upload" &&
						files &&
						typeof attachmentRef === "string"
							? {
									upload: {
										attachmentRef,
										read: (signal?: AbortSignal) =>
											files.readUpload(
												attachmentRef,
												input.capability.policy.maxUploadBytes,
												request.operationRef,
												signal,
											),
									},
								}
							: {}),
						...(fileAction && kind !== "upload" && files
							? { publishArtifact: files.publish }
							: {}),
						...(typeof args.value === "string" ? { value: args.value } : {}),
						...(typeof args.key === "string" ? { key: args.key } : {}),
						actionId: request.actionId,
						operationRef: request.operationRef,
						attemptRef: request.attemptRef,
						idempotencyKey: request.actionId,
						executionBinding: {
							agentId: request.binding.agentId,
							conversationId: request.binding.conversationId,
							executionId: request.binding.executionId,
							capabilityVersion: request.binding.capabilityVersion,
							pageRevision: request.binding.pageRevision,
							sessionGeneration: request.binding.sessionGeneration,
							resourceFence: request.binding.resourceFence,
							workloadRevision: request.binding.workloadRevision,
							imageDigest: request.binding.imageDigest,
						},
						authorization: {
							subjectId: input.subjectId,
							agentId: request.binding.agentId,
							conversationId: request.binding.conversationId,
							executionId: request.binding.executionId,
						},
					},
					signal,
					revalidateAction,
				);
				signal.throwIfAborted();
				if (record.status === "unknown")
					return readBack(request) ?? actionRecordResult(request, record);
				return actionRecordResult(request, record);
			} catch (error) {
				if (!signal.aborted) {
					const recovered = readBack(request);
					if (recovered) return recovered;
				}
				return failure(request, error, signal);
			} finally {
				signal.removeEventListener("abort", cancel);
			}
		},
		verifyFormReceipt: (receipt, signal) =>
			input.session.verifyFormReceipt?.(receipt, signal) ??
			Promise.resolve(false),
		executeSideEffect: async (
			request: RuntimeBrowserSideEffectConfirmationRequestV1,
			signal,
		): Promise<RuntimeBrowserSideEffectConfirmationResultV1> => {
			if (!input.session.confirmSideEffect || !input.subjectId)
				throw new Error("BROWSER_SIDE_EFFECT_UNAVAILABLE");
			if (
				request.binding.agentId !== input.binding.agentId ||
				request.binding.conversationId !== input.binding.conversationId ||
				request.binding.capabilityVersion !==
					input.capability.capabilityVersion ||
				request.binding.sessionGeneration !== input.binding.sessionGeneration ||
				request.binding.resourceFence !== input.binding.resourceFence ||
				request.binding.workloadRevision !== input.binding.workloadRevision ||
				request.binding.imageDigest !== input.binding.imageDigest
			)
				throw new Error("BROWSER_SIDE_EFFECT_BINDING_MISMATCH");
			const record = await input.session.confirmSideEffect({
				command: request.command,
				observeReceipt: request.observeReceipt,
				revalidate: request.revalidate,
				confirmationId: request.binding.confirmationId,
				actionId: request.binding.actionId,
				operationRef: request.binding.operationRef,
				attemptRef: request.binding.attemptRef,
				subjectId: input.subjectId,
				authorization: {
					subjectId: input.subjectId,
					agentId: request.binding.agentId,
					conversationId: request.binding.conversationId,
					executionId: request.binding.executionId,
				},
				executionBinding: {
					agentId: request.binding.agentId,
					conversationId: request.binding.conversationId,
					executionId: request.binding.executionId,
					capabilityVersion: request.binding.capabilityVersion,
					pageRevision: request.binding.pageRevision,
					sessionGeneration: request.binding.sessionGeneration,
					resourceFence: request.binding.resourceFence,
					workloadRevision: request.binding.workloadRevision,
					imageDigest: request.binding.imageDigest,
				},
				signal,
			});
			signal.throwIfAborted();
			if (record.fileSelectedLocally) await request.observeFileSelection?.();
			return {
				actionId: record.actionId,
				operationRef: request.binding.operationRef,
				attemptRef: request.binding.attemptRef,
				phase:
					record.status === "completed" ||
					(request.command !== "confirm" &&
						(record.reasonCode === "BROWSER_SIDE_EFFECT_REJECTED" ||
							record.reasonCode === "BROWSER_SIDE_EFFECT_CANCELLED"))
						? "completed"
						: record.status === "failed" || record.status === "rejected"
							? "failed"
							: "unknown",
				...(record.reasonCode ? { failureCode: record.reasonCode } : {}),
			};
		},
	};
}
