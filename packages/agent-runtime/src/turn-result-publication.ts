import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	RuntimeEventV2Schema,
	type RuntimeJournalEvent,
	type RuntimeOperationFactV2,
	RuntimeOperationFactV2Schema,
} from "@agent-infra/contracts/runtime";
import { RuntimeHostError } from "./errors.js";
import {
	isSandboxResultPlanV1,
	type SandboxResultEntryV1,
	type SandboxResultPlanV1,
	settleSandboxResultsWithoutBridgeV1,
} from "./sandbox-result-references.js";

/**
 * #3226：Claude 与 Session（Pi、ACP）Driver 共用的 Turn 级发布状态。
 *
 * 原生 Turn 以 completed 结束、最终回答已确认后保存发布计划；`stopReason`/`checkpoint`
 * 记录原生终态，计划收敛后才写终态事件，重启时沿已保存的进度继续。
 */
export interface TurnResultPublicationV1 {
	plan: SandboxResultPlanV1;
	readonly stopReason?: string;
	readonly checkpoint?: string;
}

interface PublishingTurn {
	executionId: string;
	events: RuntimeJournalEvent[];
	operationFacts?: RuntimeOperationFactV2[];
	resultPublication?: TurnResultPublicationV1;
}

export function isTurnResultPublicationV1(
	value: unknown,
): value is TurnResultPublicationV1 {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return false;
	const record = value as Record<string, unknown>;
	return (
		Object.keys(record).every((key) =>
			["plan", "stopReason", "checkpoint"].includes(key),
		) &&
		isSandboxResultPlanV1(record.plan) &&
		(record.stopReason === undefined ||
			typeof record.stopReason === "string") &&
		(record.checkpoint === undefined || typeof record.checkpoint === "string")
	);
}

/** Only an observed sandbox tool may start without a pre-dispatch intent. */
export function sandboxLocalToolId(fact: RuntimeOperationFactV2) {
	return fact.kind === "tool" && fact.executionBoundary === "sandbox-local"
		? fact.toolId
		: undefined;
}

/** The native terminal may arrive without a measured start. */
export function startsSandboxLocalObservation(fact: RuntimeOperationFactV2) {
	return (
		!!sandboxLocalToolId(fact) &&
		(fact.phase === "started" ||
			((fact.phase === "failed" || fact.phase === "completed") &&
				fact.startedAt === undefined &&
				fact.durationMs === undefined))
	);
}

/** A read-only lookup on the original native turn may confirm a previously uncertain Shell exit. */
export function confirmsUnknownShellExit(
	previous: RuntimeOperationFactV2,
	next: RuntimeOperationFactV2,
) {
	return (
		previous.kind === "tool" &&
		previous.toolId === "shell" &&
		previous.executionBoundary === "sandbox-local" &&
		previous.phase === "unknown" &&
		next.kind === "tool" &&
		next.toolId === previous.toolId &&
		next.executionBoundary === previous.executionBoundary &&
		(next.phase === "completed" || next.phase === "failed")
	);
}

/** 与 Driver 的 recordFact 相同的转换规则，在已有提交内追加一条操作事实。 */
export function appendTurnOperationFactV1(
	turn: PublishingTurn,
	input: RuntimeOperationFactV2,
	journal: { sequence: number },
	cursorPrefix: string,
	localTool: boolean | "recover-shell" = false,
) {
	const fact = RuntimeOperationFactV2Schema.parse(input);
	if (
		localTool &&
		(fact.kind !== "tool" ||
			fact.executionBoundary !== "sandbox-local" ||
			fact.phase === "intent")
	)
		throw new RuntimeHostError(
			"RUNTIME_OPERATION_CONFLICT",
			"Local tool facts cannot carry intent",
			409,
		);
	turn.operationFacts ??= [];
	const previous = turn.operationFacts
		.filter(
			(entry) =>
				entry.operationRef === fact.operationRef &&
				entry.attemptRef === fact.attemptRef,
		)
		.at(-1);
	const duplicate =
		previous &&
		previous.kind === fact.kind &&
		JSON.stringify(previous) === JSON.stringify(fact);
	if (duplicate) return true;
	// A terminal Shell row from the SDK proves both observations. Publish the pair in one journal write.
	const collapsedStart: RuntimeOperationFactV2 | undefined =
		!previous &&
		localTool &&
		fact.kind === "tool" &&
		fact.toolId === "shell" &&
		fact.executionBoundary === "sandbox-local" &&
		fact.phase !== "started" &&
		fact.phase !== "intent"
			? {
					kind: "tool",
					toolId: fact.toolId,
					executionBoundary: fact.executionBoundary,
					operationRef: fact.operationRef,
					attemptRef: fact.attemptRef,
					phase: "started",
				}
			: undefined;
	if (!previous) {
		if (
			fact.phase !== "intent" &&
			!(localTool && startsSandboxLocalObservation(fact)) &&
			!collapsedStart
		)
			throw new RuntimeHostError(
				"RUNTIME_OPERATION_CONFLICT",
				"Runtime operation must start with intent",
				409,
			);
	} else if (
		previous.kind !== fact.kind ||
		(previous.kind === "tool" &&
			fact.kind === "tool" &&
			(previous.toolId !== fact.toolId ||
				previous.executionBoundary !== fact.executionBoundary)) ||
		(previous.phase !== "intent" &&
			previous.phase !== "started" &&
			!(localTool && confirmsUnknownShellExit(previous, fact))) ||
		fact.phase === "intent"
	)
		throw new RuntimeHostError(
			"RUNTIME_OPERATION_CONFLICT",
			"Runtime operation fact transition is invalid",
			409,
		);
	const latest = new Map<string, RuntimeOperationFactV2>();
	for (const entry of turn.operationFacts)
		latest.set(JSON.stringify([entry.operationRef, entry.attemptRef]), entry);
	latest.set(JSON.stringify([fact.operationRef, fact.attemptRef]), fact);
	let reservedSlots = 0;
	// Older journals reserved only normal transitions. Honor those slots before adding new work.
	const needsShellReservations =
		!previous ||
		(fact.kind === "tool" &&
			fact.toolId === "shell" &&
			fact.executionBoundary === "sandbox-local" &&
			fact.phase === "unknown");
	for (const entry of latest.values()) {
		if (entry.phase === "intent") reservedSlots += 2;
		if (entry.phase === "started") reservedSlots++;
		if (
			needsShellReservations &&
			entry.kind === "tool" &&
			entry.toolId === "shell" &&
			entry.executionBoundary === "sandbox-local" &&
			(entry.phase === "started" || entry.phase === "unknown")
		)
			reservedSlots++;
	}
	if (
		turn.operationFacts.length + (collapsedStart ? 2 : 1) + reservedSlots >
		256
	) {
		// Older journals did not reserve a final slot after an uncertain Shell receipt.
		// Keep their original cursors readable when no correction fits.
		if (localTool === "recover-shell") return false;
		throw new RuntimeHostError(
			"RUNTIME_OPERATION_CONFLICT",
			"Runtime operation fact journal is full",
			409,
		);
	}
	if (collapsedStart) turn.operationFacts.push(collapsedStart);
	turn.operationFacts.push(fact);
	publishTurnOperationFactsV1(turn, journal, cursorPrefix);
	return true;
}

/** Upgrade only an unsealed journal; existing event keys and cursors never move. */
export function publishTurnOperationFactsV1(
	turn: PublishingTurn,
	journal: { sequence: number },
	cursorPrefix: string,
) {
	const facts = turn.operationFacts ?? [];
	const published = turn.events.filter((event) => event.type === "operation");
	if (
		published.length > facts.length ||
		published.some(
			(event, index) => !isDeepStrictEqual(event.payload, facts[index]),
		)
	)
		throw new RuntimeHostError(
			"RUNTIME_OPERATION_CONFLICT",
			"Runtime operation event does not match its journal",
			409,
		);
	if (turn.events.some((event) => event.type === "completed")) return;
	for (const fact of facts.slice(published.length)) {
		const event = RuntimeEventV2Schema.parse({
			schemaVersion: 2,
			executionId: turn.executionId,
			adapterEventKey: randomUUID(),
			cursor: `${cursorPrefix}-${journal.sequence + 1}`,
			occurredAt:
				fact.finishedAt ??
				(sandboxLocalToolId(fact) && fact.phase === "unknown"
					? undefined
					: fact.startedAt) ??
				new Date().toISOString(),
			type: "operation",
			payload: fact,
		});
		journal.sequence++;
		turn.events.push(event);
	}
}

/** journal 中同一引用、同一 descriptor 的已确认结果文件事件。 */
export function confirmedTurnResultFileIdV1(
	events: readonly RuntimeJournalEvent[],
	entry: SandboxResultEntryV1,
) {
	const descriptor = entry.descriptor;
	if (!descriptor) return undefined;
	for (const event of events)
		if (
			event.type === "file" &&
			event.schemaVersion === 2 &&
			event.payload.workspaceReference === entry.workspaceReference &&
			event.payload.name === descriptor.name &&
			event.payload.mimeType === descriptor.mediaType &&
			event.payload.sizeBytes === descriptor.sizeBytes
		)
			return event.payload.fileId;
	return undefined;
}

/** 没有执行期文件交换上下文时，就地收敛中断的发布：不重发、不新建意图。 */
export function settleTurnResultPublicationV1(
	turn: PublishingTurn,
	journal: { sequence: number },
	cursorPrefix: string,
) {
	const publication = turn.resultPublication;
	if (!publication || publication.plan.settled) return;
	const settled = settleSandboxResultsWithoutBridgeV1(
		publication.plan,
		(entry) => confirmedTurnResultFileIdV1(turn.events, entry),
	);
	for (const fact of settled.facts)
		appendTurnOperationFactV1(turn, fact, journal, cursorPrefix);
	publication.plan = settled.plan;
}
