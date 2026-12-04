import type { TaskAuthorizationBoundaryV1 } from "./task-authorization.js";
import {
	sameWecomConnectionAuthorizationFactV1,
	type WecomAuthorizationPortV1,
	type WecomConnectionAuthorizationFactV1,
	type WecomScopeV1,
	type WecomSendPortV1,
} from "./wecom-channel.js";
import type { WecomAnswerReferenceParserV1 } from "./wecom-reply-media.js";
import {
	composeWecomBoundedTextV1,
	partialWecomAnswerV1,
	wecomProgressMaximumBytesV1,
} from "./wecom-reply-text.js";

import { projectWecomVisibleDeltas } from "./wecom-visible-answer.js";

export const wecomNativeWaitingTextV1 = "<think></think>";

/** 当前连接持有者仍在处理、尚未进入终态回复的长连接回执。 */
export interface WecomProgressCandidateV1 {
	readonly receiptId: string;
	/** 回执所属的执行；Store 据此读取已有正文。 */
	readonly executionId: string;
	readonly scope: WecomScopeV1;
	readonly actorId: string;
	readonly channelRevision: string;
	readonly taskBoundary: TaskAuthorizationBoundaryV1;
	readonly connectionAuthorizationFact?: WecomConnectionAuthorizationFactV1;
	readonly replyHandle: string;
	/** 当前回复已有的持久帧序号，包括忙时控制帧。 */
	readonly streamFrameSeq: number;
	/** 已有原生等待首帧的发送意图。控制帧不能代替。 */
	readonly nativeWaitingReserved: boolean;
	/** 不透明的变化标记（最新正文事件序号）；不变时沿用上次读取的内容。 */
	readonly revision: string;
}
/** 一帧使用已持久的正文增量前缀。 */
export interface WecomProgressSnapshotV1 {
	readonly textDeltas: readonly string[];
	readonly answerComplete: boolean;
}
export interface WecomProgressStorePortV1 {
	/** 当前连接持有者的、仍在处理且距回复有效期结束超过 30 秒的长连接回执（有界）。 */
	progressCandidates(): Promise<readonly WecomProgressCandidateV1[]>;
	progressSnapshot(
		candidate: WecomProgressCandidateV1,
	): Promise<WecomProgressSnapshotV1 | null>;
	/**
	 * 发送一帧之前持久化下一个 `streamFrameSeq`。只有回执仍未进入终态回复、未过期、回复路由仍是
	 * 这一个且长连接持有者租约与隔离令牌仍属于当前 Worker 时才成功。明确未受理的帧使用下一帧序号重试。
	 * 复核失败时返回 null。
	 */
	reserveStreamFrame(
		candidate: WecomProgressCandidateV1,
	): Promise<number | null>;
}

/** 有新增可见正文才更新；第一帧独立预留为原生等待。 */
export function composeWecomProgressTextV1(input: {
	readonly snapshot: WecomProgressSnapshotV1;
	readonly answerReferences: WecomAnswerReferenceParserV1;
}): string {
	return composeWecomBoundedTextV1({
		answer: partialWecomAnswerV1(
			projectWecomVisibleDeltas(input.snapshot.textDeltas),
			input.answerReferences,
		),
		answerComplete: input.snapshot.answerComplete,
		maxBytes: wecomProgressMaximumBytesV1,
	});
}

export function createWecomProgressV1(dependencies: {
	readonly store: WecomProgressStorePortV1;
	readonly authorization: WecomAuthorizationPortV1;
	readonly sender: Pick<WecomSendPortV1, "update">;
	readonly answerReferences: WecomAnswerReferenceParserV1;
}) {
	const streams = new Map<
		string,
		{
			pushedRevision: string | null;
			pushedText: string | null;
			stopped: boolean;
			retryWaiting: boolean;
		}
	>();
	async function authorized(
		candidate: WecomProgressCandidateV1,
	): Promise<"allowed" | "denied" | "unavailable"> {
		let current: Awaited<ReturnType<WecomAuthorizationPortV1["authorize"]>>;
		try {
			current = await dependencies.authorization.authorize(
				candidate.scope,
				"use",
				candidate.taskBoundary,
				...(candidate.connectionAuthorizationFact
					? [candidate.connectionAuthorizationFact.providerId]
					: []),
			);
		} catch {
			return "unavailable";
		}
		if (current.outcome === "unavailable") return "unavailable";
		return current.outcome === "allowed" &&
			current.authority.actor.actorId === candidate.actorId &&
			current.authority.channelRevision === candidate.channelRevision &&
			sameWecomConnectionAuthorizationFactV1(
				current.authority.connectionAuthorizationFact,
				candidate.connectionAuthorizationFact,
			)
			? "allowed"
			: "denied";
	}
	return {
		/** 返回本轮交给发送者的帧数。 */
		async tick(): Promise<number> {
			const update = dependencies.sender.update;
			if (!update) return 0;
			const candidates = await dependencies.store.progressCandidates();
			const seen = new Set<string>();
			let queued = 0;
			for (const candidate of candidates) {
				seen.add(candidate.receiptId);
				try {
					let stream = streams.get(candidate.receiptId);
					if (!stream) {
						stream = {
							pushedRevision: null,
							pushedText: null,
							stopped: false,
							retryWaiting: false,
						};
						streams.set(candidate.receiptId, stream);
					}
					if (stream.stopped) continue;
					const opening =
						!candidate.nativeWaitingReserved || stream.retryWaiting;
					let text = wecomNativeWaitingTextV1;
					if (!opening) {
						if (stream.pushedRevision === candidate.revision) continue;
						const snapshot =
							await dependencies.store.progressSnapshot(candidate);
						if (!snapshot) continue;
						text = composeWecomProgressTextV1({
							snapshot,
							answerReferences: dependencies.answerReferences,
						});
						if (!text || text === stream.pushedText) {
							stream.pushedRevision = candidate.revision;
							continue;
						}
					}
					const current = stream;
					const outcome = await update({
						scope: candidate.scope,
						replyHandle: candidate.replyHandle,
						text,
						...(opening
							? {
									onWaitingUnaccepted: () => {
										current.retryWaiting = true;
									},
								}
							: { requiresNativeWaiting: true }),
						prepare: async () => {
							if (current.stopped) return false;
							const decision = await authorized(candidate);
							if (decision === "denied") current.stopped = true;
							if (decision !== "allowed") return false;
							try {
								if (
									(await dependencies.store.reserveStreamFrame(candidate)) ===
									null
								)
									return false;
								if (opening) current.retryWaiting = false;
								else {
									current.pushedRevision = candidate.revision;
									current.pushedText = text;
								}
								return true;
							} catch {
								return false;
							}
						},
					});
					if (outcome === "queued") queued++;
				} catch {
					// 单个回执的读取或路由失败不影响其他 stream，下一轮重试。
				}
			}
			for (const receiptId of streams.keys())
				if (!seen.has(receiptId)) streams.delete(receiptId);
			return queued;
		},
	};
}
