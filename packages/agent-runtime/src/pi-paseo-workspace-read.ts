import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PaseoAgentTimelineEvent } from "@getpaseo/client";
import {
	piPublishedSkillsPrefix,
	piReadCallDigest,
	piToolId,
} from "./pi-tools.js";
import type { NativeSessionOptions } from "./session-runtime-driver.js";

type TimelineItem = Extract<
	PaseoAgentTimelineEvent["event"],
	{ type: "timeline" }
>["item"];
type Tool = Extract<TimelineItem, { type: "tool_call" }>;
type Phase = "started" | "completed" | "failed" | "unknown";
type Observation = {
	toolId: string;
	turnId: string;
	callId: string;
	phase: Exclude<Phase, "unknown">;
	at?: string;
	source?: "local" | "published";
};

/** Paseo 0.17.4 renders each tool image as an assistant paragraph pointing into
 * the companion's private TMPDIR. Pages can merge it with the model's own text. */
export function piPaseoTurnText(items: TimelineItem[], tempDirectory?: string) {
	const prefix = tempDirectory && pathToFileURL(`${tempDirectory}/`).href;
	const previews = new Map<string, number>();
	let answer = "";
	for (const item of items) {
		if (
			prefix &&
			item.type === "tool_call" &&
			item.name === "read" &&
			item.status === "completed" &&
			item.detail.type === "read" &&
			item.detail.content?.endsWith("\n[image]")
		) {
			const mime = /^Read image file \[image\/(png|jpeg|gif|webp)\]/.exec(
				item.detail.content,
			)?.[1];
			if (mime) {
				const ext = mime === "jpeg" ? "jpg" : mime;
				previews.set(ext, (previews.get(ext) ?? 0) + 1);
			}
		}
		if (item.type !== "assistant_message") continue;
		answer += previews.size
			? item.text.replace(
					/\n\n!\[Image\]\((file:\/\/\/[^()\r\n]*\/)paseo-attachments-[a-zA-Z0-9]{6}\/[a-f0-9]{64}\.(png|jpg|gif|webp)\)\n\n/g,
					(paragraph: string, directory: string, ext: string) => {
						const remaining = previews.get(ext);
						if (directory !== prefix || !remaining) return paragraph;
						if (remaining === 1) previews.delete(ext);
						else previews.set(ext, remaining - 1);
						return "";
					},
				)
			: item.text;
	}
	return answer;
}

// The SDK reports the original argument. The Companion strips @, resolves file
// URLs and routes the published prefix to the Host. Only it knows its home.
function readSource(
	detail: Extract<Tool["detail"], { type: "read" | "unknown" }>,
	cwd: string,
) {
	const input =
		detail.type === "read" ? { path: detail.filePath } : detail.input;
	if (!input || typeof input !== "object" || Array.isArray(input)) return;
	// Pi announces the call before validating its required path.
	if (!("path" in input)) return "local";
	if (typeof input.path !== "string") return;
	const path = input.path.replace(/^@/, "");
	if (path === "~" || path.startsWith("~/")) return;
	try {
		const file = path.startsWith("file://") ? fileURLToPath(path) : path;
		return resolve(cwd, file).startsWith(piPublishedSkillsPrefix)
			? "published"
			: "local";
	} catch {
		return;
	}
}

/** Recover native observations only after the SDK has bound its Turn to the submitted message. */
export function piPaseoWorkspaceReadFacts(
	session: NativeSessionOptions,
	skillReads?: ReadonlySet<string>,
) {
	const pending: Observation[] = [];
	const calls = new Map<
		string,
		{
			toolId: string;
			operationRef: string;
			attemptRef: string;
			startedAt?: string;
			phase: Phase;
		}
	>();
	// With both sources available, the protected reader owns its call before the native result.
	const starts = new Map<string, string | undefined>();
	async function record(
		callId: string,
		toolId: string,
		phase: Phase,
		at?: string,
	) {
		const previous = calls.get(callId);
		if (previous && previous.toolId !== toolId)
			throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
		if (previous?.phase === phase || (previous && phase === "started")) return;
		if (previous && previous.phase !== "started")
			throw new Error("RUNTIME_ACCEPTANCE_UNKNOWN");
		const identity = previous ?? {
			toolId,
			operationRef: randomUUID(),
			attemptRef: randomUUID(),
			...(phase === "started" && at ? { startedAt: at } : {}),
		};
		await session.recordOperationFact?.({
			kind: "tool",
			toolId,
			executionBoundary: "sandbox-local",
			operationRef: identity.operationRef,
			attemptRef: identity.attemptRef,
			...(identity.startedAt ? { startedAt: identity.startedAt } : {}),
			phase,
			...(phase !== "started" && at ? { finishedAt: at } : {}),
			...(phase === "failed"
				? { failureCode: "operation_failed" }
				: phase === "unknown"
					? { failureCode: "recovery_unconfirmed" }
					: {}),
		});
		calls.set(callId, { ...identity, phase });
		if (phase !== "unknown")
			await session.update({
				type: "tool",
				payload: { toolCallId: callId, name: toolId, phase },
			});
	}
	return {
		observe(turnId: string | null | undefined, item: Tool, at?: string) {
			if (
				!turnId ||
				!item.callId ||
				!["read", "write", "edit", "ls", "find", "grep"].includes(item.name)
			)
				return;
			const detailType =
				item.name === "ls" || item.name === "find" || item.name === "grep"
					? "search"
					: item.name;
			if (item.detail.type !== detailType && item.detail.type !== "unknown")
				return;
			if (
				item.status !== "running" &&
				item.status !== "failed" &&
				(item.status !== "completed" || item.detail.type !== detailType)
			)
				return;
			pending.push({
				turnId,
				toolId: piToolId(item.name),
				callId: piReadCallDigest(item.callId),
				phase: item.status === "running" ? "started" : item.status,
				source:
					item.name === "read" &&
					skillReads &&
					(item.detail.type === "read" || item.detail.type === "unknown")
						? readSource(item.detail, session.cwd)
						: "local",
				at,
			});
		},
		async reconcile(boundTurn: string) {
			for (const {
				turnId,
				callId,
				toolId,
				phase,
				at,
				source,
			} of pending.splice(0)) {
				if (turnId !== boundTurn || skillReads?.has(callId)) continue;
				if (phase === "started") {
					if (calls.has(callId)) continue;
					if (!skillReads || source === "local")
						await record(callId, toolId, phase, at);
					else if (!starts.has(callId)) starts.set(callId, at);
					continue;
				}
				if (phase === "completed" && source === "published") {
					if (!starts.has(callId)) starts.set(callId, undefined);
					continue;
				}
				if (!calls.has(callId) && (toolId !== "Grep" || starts.has(callId)))
					await record(callId, toolId, "started", starts.get(callId));
				starts.delete(callId);
				await record(callId, toolId, phase, at);
			}
		},
		async close() {
			let unfinished = [...starts.keys()].some(
				(callId) => !skillReads?.has(callId),
			);
			starts.clear();
			for (const [callId, call] of calls) {
				if (call.phase !== "started") continue;
				await record(callId, call.toolId, "unknown");
				unfinished = true;
			}
			return unfinished;
		},
	};
}
