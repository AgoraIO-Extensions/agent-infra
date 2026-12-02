import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import { z } from "zod";
import {
	type openCodeDeploymentReadActions,
	openCodeDeploymentReadPath,
	openCodeDeploymentSkillInstructions,
} from "./opencode-deployment-skills.js";
import type { PaseoTransport } from "./paseo-transport.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";

type Request = Extract<
	PaseoAgentTimelineEvent["event"],
	{ type: "permission_requested" }
>["request"];
type Page = Awaited<ReturnType<PaseoTransport["timeline"]>>;
type Actions = ReturnType<typeof openCodeDeploymentReadActions>;
export interface OpenCodePaseoRead {
	actions?: Pick<Actions, "allow" | "finishTool" | "entriesForPrompt">;
	todo?: {
		recordOperationFact: NonNullable<
			NativeSessionOptions["recordOperationFact"]
		>;
	};
	writeInstructions(text: string): Promise<void>;
	respond: PaseoTransport["respondToPermission"];
}
const metadata = z.object({
	toolCallId: z.string().min(1),
	rawRequest: z.object({
		sessionId: z.string().min(1),
		toolCall: z.object({
			toolCallId: z.string(),
			title: z.string(),
			kind: z.enum(["read", "edit", "other"]),
			rawInput: z.unknown().optional(),
		}),
		options: z.array(
			z.object({ optionId: z.string().min(1), kind: z.string() }),
		),
	}),
});
export function openPaseoReadTurn(
	session: NativeSessionOptions,
	read: OpenCodePaseoRead,
	signal: AbortSignal,
) {
	const seen = new Set<string>();
	const calls = new Set<string>();
	const pending: Request[] = [];
	const rejected = new Set<string>();
	const running = new Set<string>();
	const observedFailures = new Set<string>();
	const todoAllowed = new Map<
		string,
		{
			agentId: string;
			provider: string;
			nativeSessionId: string;
			turnId: string;
		}
	>();
	const todoAnswered = new Set<string>();
	const todoFinished = new Set<string>();
	let commands: readonly { name: string }[] = [];
	async function answer(request: Request, page: Page, turnId: string) {
		const id = session.runtimeSessionRef;
		const meta = metadata.safeParse(request.metadata).data;
		const options = meta?.rawRequest.options ?? [];
		const uniqueOption = (kind: string) => {
			const matches = options.filter((option) => option.kind === kind);
			const value = matches[0]?.optionId;
			return matches.length === 1 &&
				options.filter((option) => option.optionId === value).length === 1
				? value
				: undefined;
		};
		const allow = uniqueOption("allow_once");
		const deny = uniqueOption("reject_once");
		const callId = meta?.toolCallId;
		const rows = page.entries.filter(
			(row) => row.item.type === "tool_call" && row.item.callId === callId,
		);
		const row = rows[0];
		const original = rows.length === 1 && row?.turnId === turnId;
		const kind = meta?.rawRequest.toolCall.kind;
		const todo =
			meta?.rawRequest.toolCall.title === "todowrite" && kind === "other";
		const file =
			(request.detail?.type === "read" || request.detail?.type === "edit") &&
			request.detail.type === kind
				? request.detail.filePath
				: undefined;
		const native = meta?.rawRequest.toolCall;
		const staged =
			kind === "edit" &&
			native &&
			z.object({ filepath: z.literal(native.title) }).safeParse(native.rawInput)
				.success
				? native.title
				: undefined;
		const matches = kind === "read" ? native?.title === "read" : !!staged;
		let current: false | (() => void) = false;
		if (
			meta &&
			callId &&
			allow &&
			deny &&
			original &&
			row.item.type === "tool_call" &&
			matches &&
			kind &&
			row.item.name === kind &&
			row.item.status === "running" &&
			(row.item.detail.type === "read" || row.item.detail.type === "edit") &&
			row.item.detail.type === kind &&
			row.item.detail.filePath === file &&
			file &&
			request.provider === "acp" &&
			request.kind === "tool" &&
			request.name === kind &&
			page.agent?.id === id &&
			page.agent.provider === "agent-infra-opencode" &&
			page.agent.persistence?.sessionId === meta.rawRequest.sessionId &&
			callId === meta.rawRequest.toolCall.toolCallId &&
			!calls.has(callId) &&
			!observedFailures.has(callId)
		) {
			calls.add(callId);
			signal.throwIfAborted();
			try {
				const path = openCodeDeploymentReadPath(file);
				if (!read.actions) throw new Error("read actions unavailable");
				current =
					kind === "edit"
						? await read.actions.allow(callId, path, commands, kind, staged)
						: await read.actions.allow(callId, path, commands);
			} catch {
				// An ambiguous or withdrawn source still needs an explicit one-time refusal.
				current = false;
			}
			if (current) running.add(callId);
		}
		if (
			todo &&
			read.todo &&
			meta &&
			callId &&
			allow &&
			deny &&
			original &&
			row.item.type === "tool_call" &&
			row.item.name === "other" &&
			row.item.status === "running" &&
			request.provider === "acp" &&
			request.kind === "tool" &&
			request.name === "other" &&
			page.agent?.id === id &&
			page.agent.provider === "agent-infra-opencode" &&
			page.agent.persistence?.sessionId === meta.rawRequest.sessionId &&
			callId === meta.rawRequest.toolCall.toolCallId &&
			!todoAllowed.has(callId) &&
			!todoAnswered.has(callId) &&
			!todoFinished.has(callId)
		) {
			todoAllowed.set(callId, {
				agentId: page.agent.id,
				provider: page.agent.provider,
				nativeSessionId: meta.rawRequest.sessionId,
				turnId,
			});
		}
		// The official reply is made once, including when its acknowledgment is lost.
		await read.respond(id, request.id, () => {
			if (current && allow) {
				try {
					signal.throwIfAborted();
					current();
					return { behavior: "allow", selectedActionId: allow };
				} catch {
					/* The original grant expired before the reply. */
				}
			}
			if (
				todo &&
				todoAllowed.has(callId ?? "") &&
				!todoAnswered.has(callId ?? "") &&
				allow
			) {
				try {
					signal.throwIfAborted();
					return { behavior: "allow", selectedActionId: allow };
				} catch {
					/* A disconnected or aborted turn must refuse the pending grant. */
				}
			}
			if (original && callId) rejected.add(callId);
			return { behavior: "deny", ...(deny ? { selectedActionId: deny } : {}) };
		});
		if (todo && callId && todoAllowed.has(callId)) todoAnswered.add(callId);
	}

	return {
		async prepare(rows: readonly { name: string }[]) {
			commands = rows;
			if (read.actions)
				await read.writeInstructions(
					openCodeDeploymentSkillInstructions(
						read.actions.entriesForPrompt(rows),
					),
				);
		},
		request(request: Request) {
			if (seen.has(request.id)) return;
			seen.add(request.id);
			pending.push(request);
		},
		async reconcile(page: Page, turnId: string) {
			const failedCalls: string[] = [];
			for (const row of page.entries) {
				const item = row.item;
				if (row.turnId !== turnId || item.type !== "tool_call") continue;
				if (item.status !== "completed" && item.status !== "failed") continue;
				if (
					item.name === "other" &&
					item.metadata?.title !== undefined &&
					row.turnId === turnId &&
					(() => {
						const binding = todoAllowed.get(item.callId);
						return (
							binding &&
							binding.agentId === page.agent?.id &&
							binding.provider === page.agent?.provider &&
							binding.nativeSessionId === page.agent?.persistence?.sessionId &&
							binding.turnId === row.turnId
						);
					})() &&
					!todoFinished.has(item.callId)
				) {
					if (read.todo)
						await read.todo.recordOperationFact({
							kind: "tool",
							toolId: "TodoWrite",
							executionBoundary: "sandbox-local",
							operationRef: createHash("sha256")
								.update(
									JSON.stringify([
										"opencode-paseo",
										session.executionId,
										turnId,
										item.callId,
									]),
								)
								.digest("hex"),
							attemptRef: createHash("sha256")
								.update(
									JSON.stringify([
										"opencode-paseo",
										session.executionId,
										turnId,
										item.callId,
									]),
								)
								.digest("hex"),
							phase: item.status,
							...(row.timestamp && { finishedAt: row.timestamp }),
							...(item.status === "failed" && {
								failureCode: "operation_failed",
							}),
						});
					todoFinished.add(item.callId);
				}
				if (running.delete(item.callId)) {
					await read.actions?.finishTool(item.callId, item.status);
					if (item.status === "failed") rejected.add(item.callId);
				}
				if (item.status === "failed") failedCalls.push(item.callId);
			}
			// One SDK page may already show the entry read completed alongside its next permission.
			for (const request of pending.splice(0))
				await answer(request, page, turnId);
			if (
				page.agent?.id === session.runtimeSessionRef &&
				page.agent.provider === "agent-infra-opencode" &&
				page.agent.persistence?.sessionId
			) {
				for (const row of page.entries) {
					const item = row.item;
					if (
						row.turnId !== turnId ||
						item.type !== "tool_call" ||
						item.name !== "read" ||
						item.status !== "failed" ||
						item.detail.type !== "read" ||
						!item.detail.filePath ||
						!item.callId ||
						calls.has(item.callId) ||
						rejected.has(item.callId) ||
						observedFailures.has(item.callId)
					)
						continue;
					const path = relative(
						session.cwd,
						resolve(session.cwd, item.detail.filePath),
					);
					if (path === ".." || path.startsWith("../") || isAbsolute(path))
						continue;
					const ref = createHash("sha256")
						.update(
							JSON.stringify([
								"opencode-paseo",
								session.executionId,
								turnId,
								item.callId,
							]),
						)
						.digest("hex");
					// A native Read may fail before a protected view or a permission request exists.
					await session.recordOperationFact?.({
						kind: "tool",
						toolId: "Read",
						executionBoundary: "sandbox-local",
						operationRef: ref,
						attemptRef: ref,
						phase: "failed",
						failureCode: "operation_failed",
						...(row.timestamp && { finishedAt: row.timestamp }),
					});
					observedFailures.add(item.callId);
				}
			}
			return failedCalls.some((id) => rejected.has(id));
		},
		async close() {
			for (const callId of running)
				await read.actions?.finishTool(callId, "unknown");
		},
	};
}
