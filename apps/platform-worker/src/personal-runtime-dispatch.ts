import { createHash } from "node:crypto";
import {
	ExternalRuntimeAccepted,
	ExternalRuntimeDirectory,
	ExternalRuntimeResultReceipt,
	ExternalRuntimeUnsent,
} from "@agent-infra/contracts/pilot";
import {
	type ConversationDispatchClaimV1,
	type ConversationEventCommandV1,
	conversationExecutionSourceV1,
} from "@agent-infra/platform-core";
import {
	type ExternalServiceStore,
	PersonalRuntimeForbidden,
} from "@agent-infra/platform-store";
import {
	ExternalServiceHttpError,
	type ExternalServiceRequest,
	readExternalServiceManifest,
} from "./external-service-client.js";

type Store = Pick<
	ExternalServiceStore,
	| "personalExecutionReceipt"
	| "personalExecutionBinding"
	| "reservePersonalRuntimeSubmit"
	| "recordPersonalRuntimeSession"
>;
type Binding = NonNullable<
	Awaited<ReturnType<Store["personalExecutionBinding"]>>
>;
type Client = <T>(
	binding: Binding,
	signal: AbortSignal,
	use: (request: ExternalServiceRequest) => Promise<T>,
) => Promise<T>;
type Persist = {
	persist(
		command: ConversationEventCommandV1,
	): Promise<{ outcome: "accepted" | "replayed" | "stale" }>;
};
type Result =
	| ReturnType<typeof ExternalRuntimeResultReceipt.parse>
	| ReturnType<typeof ExternalRuntimeAccepted.parse>;
type Outcome =
	| "hosted"
	| "denied"
	| "unavailable"
	| "unknown"
	| "continuation_unknown"
	| "result_unknown"
	| "running"
	| "completed"
	| "failed"
	| "terminal"
	| "stale";

// The event digest covers escaped JSON, including the original IDs and cursor. Reserve its envelope first.
function* answerChunks(text: string) {
	const contentBytes = 60 * 1024;
	let start = 0;
	let end = 0;
	let bytes = 0;
	for (const point of text) {
		const size =
			point.charCodeAt(0) > 0x7f
				? Buffer.byteLength(point)
				: JSON.stringify(point).length - 2;
		if (bytes + size > contentBytes) {
			yield text.slice(start, end);
			start = end;
			bytes = 0;
		}
		end += point.length;
		bytes += size;
	}
	if (end > start) yield text.slice(start);
}

export function createPersonalRuntimeDispatch(
	store: Store,
	authorize: (
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	) => Promise<"allowed" | "denied" | "unavailable">,
	client: Client,
	events: Persist,
) {
	async function deliver(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	): Promise<Outcome> {
		const recovering =
			claim.executionStatus === "unknown" ||
			claim.executionStatus === "processing";
		let attempted = recovering;
		try {
			const binding = await store.personalExecutionBinding(claim.executionId);
			if (!binding) return "hosted";
			if (
				claim.principal?.kind !== "user" ||
				claim.principal.id !== binding.ownerId ||
				claim.actorId !== binding.ownerId ||
				claim.channelId === "api:application" ||
				conversationExecutionSourceV1(claim.channelId) === "eval"
			)
				return recovering ? "unknown" : "denied";
			if (
				claim.operation !== "conversation.turn.submit.v1" &&
				claim.operation !== "conversation.turn.regenerate.v1"
			)
				return recovering ? "unknown" : "denied";
			if (
				!claim.input?.text ||
				claim.input.attachments.length ||
				(claim.stopPending && !recovering)
			)
				return attempted ? "unknown" : "denied";
			const current = await authorize(claim, signal);
			if (current !== "allowed") return recovering ? "unknown" : current;
			const text = claim.input.text;
			const common = {
				schemaVersion: 1 as const,
				instanceId: binding.serviceId,
				subjectId: binding.ownerId,
				deviceRef: binding.deviceRef,
				runtimeRef: binding.runtimeRef,
				conversationId: claim.conversationId,
				executionId: claim.executionId,
			};
			return await client(
				binding,
				signal,
				async (request): Promise<Outcome> => {
					await readExternalServiceManifest(
						request,
						binding.serviceId,
						"execution",
					);
					const directory = ExternalRuntimeDirectory.parse(
						await request("/v1/resources/query", {
							schemaVersion: 1,
							subjectId: binding.ownerId,
						}),
					);
					if (
						directory.instanceId !== binding.serviceId ||
						directory.subjectId !== binding.ownerId
					)
						return recovering ? "unknown" : "denied";
					const device = directory.devices.find(
						(d) => d.ref === binding.deviceRef,
					);
					const target = device?.runtimes.find(
						(r) => r.ref === binding.runtimeRef,
					);
					if (!device || !target?.capabilities.includes("execute"))
						return recovering ? "unknown" : "denied";
					if (
						!attempted &&
						(device.status !== "online" || target.status !== "available")
					)
						return "unavailable";
					const beforeDelivery = await authorize(claim, signal);
					if (beforeDelivery !== "allowed")
						return recovering ? "unknown" : beforeDelivery;
					signal.throwIfAborted();
					const reservation = await store.reservePersonalRuntimeSubmit(
						claim,
						target.capabilities.includes("resume"),
					);
					attempted = true;
					let result: Result | undefined;
					if (reservation.firstSubmit && claim.stopPending) return "unknown";
					let shouldSubmit = reservation.firstSubmit;
					if (!shouldSubmit) {
						const query =
							reservation.sessionRef === null
								? common
								: { ...common, sessionRef: reservation.sessionRef };
						const receipt = await request("/v1/executions/result", query);
						const unsent = ExternalRuntimeUnsent.safeParse(receipt);
						if (unsent.success) {
							if (claim.stopPending) return "unknown";
							const proof = unsent.data;
							if (
								reservation.sessionRef !== null ||
								!reservation.previous ||
								proof.previousExecutionId !==
									reservation.previous.executionId ||
								proof.instanceId !== common.instanceId ||
								proof.subjectId !== common.subjectId ||
								proof.deviceRef !== common.deviceRef ||
								proof.runtimeRef !== common.runtimeRef ||
								proof.conversationId !== common.conversationId ||
								proof.executionId !== common.executionId
							)
								return "unknown";
							if (
								!target.capabilities.includes("resume") ||
								device.status !== "online" ||
								target.status !== "available" ||
								(await authorize(claim, signal)) !== "allowed"
							)
								return "unavailable";
							// Recheck durable authority and the lease after reading the Adapter's proof.
							const currentReservation =
								await store.reservePersonalRuntimeSubmit(claim, true);
							if (
								currentReservation.firstSubmit ||
								currentReservation.sessionRef !== null ||
								currentReservation.previous?.executionId !==
									proof.previousExecutionId
							)
								return "unknown";
							shouldSubmit = true;
						} else result = ExternalRuntimeResultReceipt.parse(receipt);
					}
					if (shouldSubmit) {
						let receipt: unknown;
						try {
							receipt = await request("/v1/executions", {
								...common,
								text,
								...(reservation.previous
									? { previousExecutionId: reservation.previous.executionId }
									: {}),
							});
						} catch (error) {
							if (
								!reservation.previous &&
								error instanceof ExternalServiceHttpError &&
								(error.status === 401 || error.status === 403)
							)
								return "denied";
							throw error;
						}
						result = ExternalRuntimeAccepted.parse(receipt);
					}
					if (
						!result ||
						result.instanceId !== common.instanceId ||
						result.subjectId !== common.subjectId ||
						result.deviceRef !== common.deviceRef ||
						result.runtimeRef !== common.runtimeRef ||
						result.conversationId !== common.conversationId ||
						result.executionId !== common.executionId ||
						(reservation.sessionRef !== null &&
							reservation.sessionRef !== result.sessionRef)
					)
						return "unknown";
					const beforeRead = await authorize(claim, signal);
					if (beforeRead !== "allowed") return "unknown";
					const workspaceCwd =
						result.workspace.status === "verified"
							? result.workspace.cwd
							: reservation.workspaceCwd;
					if (
						reservation.workspaceCwd !== null &&
						reservation.workspaceCwd !== workspaceCwd
					)
						return "unknown";
					const observedAt = new Date().toISOString();
					const previousEvents = await store.recordPersonalRuntimeSession(
						claim,
						{
							sessionRef: result.sessionRef,
							workspaceCwd,
						},
					);
					const sessionDigest = createHash("sha256")
						.update(result.sessionRef)
						.digest("hex");
					async function persist(
						key: string,
						event: ConversationEventCommandV1["event"],
						transition?: ConversationEventCommandV1["transition"],
					) {
						const adapterEventKey = `${key}:${sessionDigest}`;
						const saved = await events.persist({
							schemaVersion: 1,
							conversationId: claim.conversationId,
							executionId: claim.executionId,
							sessionGeneration: claim.sessionGeneration,
							deliveryFence: claim.executionDeliveryFence,
							adapterEventKey,
							runtimeCursor: adapterEventKey,
							occurredAt: previousEvents.get(adapterEventKey) ?? observedAt,
							event,
							dispatchLease: {
								schemaVersion: 1,
								itemId: claim.itemId,
								leaseOwner: claim.leaseOwner,
								deliveryFence: claim.deliveryFence,
							},
							...(transition ? { transition } : {}),
						});
						return saved.outcome !== "stale";
					}
					if (
						!(await persist(
							workspaceCwd === null
								? "external-workspace-unverified"
								: "external-workspace-verified",
							{
								type: "execution.detail",
								category: "status",
								summary:
									workspaceCwd === null
										? "供应方未能核实实际工作区"
										: `实际工作区 ${workspaceCwd}`,
							},
						))
					)
						return "stale";
					if ("status" in result && result.status === "result_pending_unknown")
						return "result_unknown";
					if (!("status" in result) || result.status === "running")
						return "running";
					if (result.status === "completed") {
						// A previously persisted unsuffixed answer is always a complete single event.
						const chunks = previousEvents.has(
							`external-answer:${sessionDigest}`,
						)
							? [result.text]
							: [...answerChunks(result.text)];
						const prefix =
							chunks.length > 1
								? `external-answer-${createHash("sha256").update(result.text).digest("hex")}-`
								: "external-answer";
						const chunkPrefix = chunks.length > 1 ? prefix : null;
						if (
							[...previousEvents.keys()].some(
								(key) =>
									key.startsWith("external-answer-") &&
									(!chunkPrefix || !key.startsWith(chunkPrefix)),
							)
						)
							return "unknown";
						for (const [index, text] of chunks.entries()) {
							const key = chunks.length > 1 ? `${prefix}${index + 1}` : prefix;
							if (!(await persist(key, { type: "text.delta", text })))
								return "stale";
						}
					}
					const status = result.status;
					if (
						!(await persist(
							"external-terminal",
							{ type: "execution.status", status },
							{ executionStatus: status, conversationStatus: "ready" },
						))
					)
						return "stale";
					return status;
				},
			);
		} catch (error) {
			if (
				error instanceof PersonalRuntimeForbidden ||
				(error instanceof ExternalServiceHttpError &&
					(error.status === 401 || error.status === 403))
			)
				return attempted ? "unknown" : "denied";
			return attempted ? "unknown" : "unavailable";
		}
	}

	return async function dispatch(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	): Promise<Outcome> {
		const terminal = ["completed", "failed", "cancelled"].includes(
			claim.executionStatus,
		);
		const outcome = terminal ? "terminal" : await deliver(claim, signal);
		if (outcome !== "unknown" && outcome !== "terminal") return outcome;
		try {
			// A receipt may have committed in this delivery before its response was lost.
			const receipt = await store.personalExecutionReceipt(claim.executionId);
			if (receipt === "hosted") return terminal ? "hosted" : "unavailable";
			if (terminal) return "terminal";
			if (receipt === "accepted") return "result_unknown";
			return receipt === "continuation" ? "continuation_unknown" : "unknown";
		} catch {
			// Retry classification without changing the Execution when its durable state cannot be read.
			return "unavailable";
		}
	};
}
