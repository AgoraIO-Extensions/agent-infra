import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeOperationFactV2 } from "@agent-infra/contracts/runtime";
import { readCodexWorkspaceTextFile } from "./codex-workspace-read-tool.js";
import type {
	RuntimeExternalActionAuthorizer,
	RuntimeOriginalEvidenceBinding,
} from "./driver.js";
import type { WorkspaceSummaryReader } from "./paseo-fixed-skill-invocation.js";
import type { RuntimeOriginalExecutionRef } from "./runtime-authorization.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";

type Original = RuntimeOriginalExecutionRef & { nativeSessionRef: string };
type Fact = Extract<RuntimeOperationFactV2, { kind: "tool" }>;

export interface PaseoWorkspaceSummary {
	readonly read: WorkspaceSummaryReader;
	readonly authorize: RuntimeExternalActionAuthorizer;
	resolveOriginal(reference: Original): Promise<RuntimeOriginalEvidenceBinding>;
	awaitAck(
		reference: Original,
		cursor: string,
		signal: AbortSignal,
	): Promise<void>;
}

function denied(): never {
	throw new Error("RUNTIME_AUTHORIZATION_DENIED");
}

// Only the Host's already admitted, explicit selection can initiate this read.
// The model, daemon and workspace cannot choose another path or issue a call.
export async function readPaseoWorkspaceSummary(
	session: NativeSessionOptions,
	access: PaseoWorkspaceSummary,
	parentOperationRef: string,
	signal: AbortSignal,
	assertModelCurrent: () => void,
) {
	const skill = session.paseoCodexSkill;
	const control = skill?.workspaceSummary;
	const record = session.recordOperationFact;
	const cursor = session.connectionFactCursor;
	const scope = session.connectionReference;
	if (
		!skill ||
		!control ||
		skill.selection.name !== "workspace-summary" ||
		!scope ||
		scope.executionId !== session.executionId ||
		!record ||
		!cursor ||
		skill.authority.nativeSessionRef !== session.runtimeSessionRef ||
		!isDeepStrictEqual(scope, control.original.scope)
	)
		denied();
	const original = { ...scope, nativeSessionRef: session.runtimeSessionRef };
	const toolId = "workspace.read_text_file";
	const identity = {
		kind: "tool" as const,
		toolId,
		operationRef: randomUUID(),
		attemptRef: randomUUID(),
	};
	const action = {
		...identity,
		nativeSessionRef: session.runtimeSessionRef,
		executionId: scope.executionId,
		runtimeOperationId: scope.executionId,
	};
	const intent: Fact = { ...identity, parentOperationRef, phase: "intent" };
	const current = () => {
		signal.throwIfAborted();
		control.assertCurrent();
		assertModelCurrent();
	};
	const confirmOriginal = async () => {
		current();
		if (
			!isDeepStrictEqual(
				await access.resolveOriginal(original),
				control.original,
			)
		)
			denied();
		current();
	};
	const authorize = async () => {
		await confirmOriginal();
		const grant = await access.authorize(action);
		if (!grant?.revalidate || grant.relayKey !== undefined) denied();
		const check = () => {
			control.assertCurrent();
			if (grant.revalidate?.() !== undefined) denied();
		};
		check();
		current();
		return check;
	};
	const acknowledge = async (fact: Fact) => {
		const saved = cursor(fact);
		if (!saved) denied();
		await access.awaitAck(original, saved, signal);
		current();
	};
	await confirmOriginal();
	await record(intent);
	let startedAt: string | undefined;
	let terminal = false;
	try {
		await authorize();
		await acknowledge(intent);
		await control.revalidate();
		const beforeRead = await authorize();
		startedAt = new Date().toISOString();
		await record({ ...intent, phase: "started", startedAt });
		beforeRead();
		current();
		const result = await readCodexWorkspaceTextFile(
			session.cwd,
			skill.selection.parameter,
			signal,
		).catch((error: unknown) => {
			if (
				error instanceof Error &&
				error.message === "WORKSPACE_FILE_UNAVAILABLE"
			)
				return { reason: "workspace_file_unavailable" as const };
			throw error;
		});
		const check = await authorize();
		const phase = "reason" in result ? "failed" : "completed";
		const outcome: Fact = {
			...intent,
			phase,
			startedAt,
			finishedAt: new Date().toISOString(),
			...(phase === "failed" && { failureCode: "operation_failed" as const }),
		};
		await record(outcome);
		terminal = true;
		await acknowledge(outcome);
		await control.revalidate();
		await confirmOriginal();
		check();
		await session.update({
			type: "tool",
			payload: { toolCallId: identity.operationRef, name: toolId, phase },
		});
		current();
		check();
		return { result, check };
	} catch (error) {
		if (!terminal)
			await record({
				...intent,
				phase: startedAt ? "unknown" : "failed",
				...(startedAt && { startedAt }),
				finishedAt: new Date().toISOString(),
				failureCode: startedAt ? "recovery_unconfirmed" : "operation_failed",
			}).catch(() => {});
		throw error;
	}
}
