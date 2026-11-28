import { createHash } from "node:crypto";
import {
	ExternalRuntimeAccepted,
	ExternalRuntimeDirectory,
	ExternalRuntimeResult,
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
	| ReturnType<typeof ExternalRuntimeResult.parse>
	| ReturnType<typeof ExternalRuntimeAccepted.parse>;
type Outcome =
	| "hosted"
	| "denied"
	| "unavailable"
	| "unknown"
	| "running"
	| "completed"
	| "failed"
	| "terminal"
	| "stale";

export function createPersonalRuntimeDispatch(
	store: Store,
	authorize: (
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	) => Promise<"allowed" | "denied" | "unavailable">,
	client: Client,
	events: Persist,
) {
	return async function dispatch(
		claim: ConversationDispatchClaimV1,
		signal: AbortSignal,
	): Promise<Outcome> {
		let attempted =
			claim.executionStatus === "unknown" ||
			claim.executionStatus === "processing";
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
				return "denied";
			if (
				claim.operation !== "conversation.turn.submit.v1" &&
				claim.operation !== "conversation.turn.regenerate.v1"
			)
				return "denied";
			if (["completed", "failed", "cancelled"].includes(claim.executionStatus))
				return "terminal";
			if (
				!claim.input?.text ||
				claim.input.attachments.length ||
				claim.stopPending
			)
				return attempted ? "unknown" : "denied";
			const current = await authorize(claim, signal);
			if (current !== "allowed") return current;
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
						return "denied";
					const device = directory.devices.find(
						(d) => d.ref === binding.deviceRef,
					);
					const target = device?.runtimes.find(
						(r) => r.ref === binding.runtimeRef,
					);
					if (!device || !target?.capabilities.includes("execute"))
						return "denied";
					if (
						!attempted &&
						(device.status !== "online" || target.status !== "available")
					)
						return "unavailable";
					const beforeDelivery = await authorize(claim, signal);
					if (beforeDelivery !== "allowed") return beforeDelivery;
					signal.throwIfAborted();
					const reservation = await store.reservePersonalRuntimeSubmit(claim);
					attempted = true;
					let result: Result;
					if (reservation.firstSubmit) {
						result = ExternalRuntimeAccepted.parse(
							await request("/v1/executions", { ...common, text }),
						);
					} else {
						const query =
							reservation.sessionRef === null
								? common
								: { ...common, sessionRef: reservation.sessionRef };
						result = ExternalRuntimeResult.parse(
							await request("/v1/executions/result", query),
						);
					}
					if (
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
					if (beforeRead !== "allowed") return beforeRead;
					const workspaceCwd =
						result.workspace.status === "verified"
							? result.workspace.cwd
							: reservation.workspaceCwd;
					if (
						reservation.workspaceCwd !== null &&
						reservation.workspaceCwd !== workspaceCwd
					)
						return "unknown";
					await store.recordPersonalRuntimeSession(claim, {
						sessionRef: result.sessionRef,
						workspaceCwd,
					});
					const sessionDigest = createHash("sha256")
						.update(result.sessionRef)
						.digest("hex");
					async function persist(
						key: string,
						event: ConversationEventCommandV1["event"],
						transition?: ConversationEventCommandV1["transition"],
					) {
						const saved = await events.persist({
							schemaVersion: 1,
							conversationId: claim.conversationId,
							executionId: claim.executionId,
							sessionGeneration: claim.sessionGeneration,
							deliveryFence: claim.executionDeliveryFence,
							adapterEventKey: `${key}:${sessionDigest}`,
							runtimeCursor: `${key}:${sessionDigest}`,
							occurredAt: reservation.reservedAt,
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
					if (!("status" in result) || result.status === "running")
						return "running";
					if (
						result.status === "completed" &&
						result.text &&
						!(await persist("external-answer", {
							type: "text.delta",
							text: result.text,
						}))
					)
						return "stale";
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
			if (error instanceof PersonalRuntimeForbidden) return "denied";
			if (
				error instanceof ExternalServiceHttpError &&
				(error.status === 401 || error.status === 403)
			)
				return "denied";
			return attempted ? "unknown" : "unavailable";
		}
	};
}
