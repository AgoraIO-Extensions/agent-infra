import { expect, it } from "vitest";
import type { TaskAuthorizationBoundaryV1 } from "./task-authorization.js";
import {
	createWecomQueueNoticeV1,
	type WecomQueueNoticeV1,
	wecomQueuedTextV1,
	wecomQueueFullTextV1,
} from "./wecom-channel.js";

const taskBoundary: TaskAuthorizationBoundaryV1 = {
	schemaVersion: 1,
	principal: { kind: "user", id: "sender" },
	agentId: "agent",
	channelId: "wecom_bot:binding",
	identityRevision: "identity-1",
	agentAuthorizationRevision: "auth-1",
	accessSources: [{ kind: "organization", organizationId: "org" }],
};
const notice = {
	scope: {
		agentId: "agent",
		bindingReference: "binding",
		kind: "wecom_bot",
		senderId: "sender",
		peerId: "peer",
		conversationType: "single",
		threadId: null,
	},
	receiptId: "receipt",
	executionId: "execution",
	replyHandle: "handle",
	actorId: "sender",
	channelRevision: "channel-1",
	taskBoundary,
} as const;

it("sends only eligible busy controls on their original reply context", async () => {
	let kind: WecomQueueNoticeV1["kind"] | undefined = "interrupt";
	let permitted = true;
	let reserve: "send" | "suppressed" | "stale" = "send";
	const frames: string[] = [];
	const controls = createWecomQueueNoticeV1({
		store: {
			listQueueNotices: async () => (kind ? [{ ...notice, kind }] : []),
			reserveBusyNotice: async () => reserve,
		},
		authorization: {
			authorize: async () =>
				permitted
					? {
							outcome: "allowed",
							authority: {
								managementRevision: 1,
								channelRevision: notice.channelRevision,
								actor: {
									schemaVersion: 1,
									actorId: notice.actorId,
									agentId: taskBoundary.agentId,
									channelId: taskBoundary.channelId,
									authorizationRevision:
										taskBoundary.agentAuthorizationRevision,
									supportsSupplementaryInstruction: true,
									taskBoundary,
								},
							},
						}
					: { outcome: "denied" },
		},
		sender: {
			async update(input) {
				if (!(await input.prepare())) return "failed";
				expect(input.replyHandle).toBe(notice.replyHandle);
				frames.push(input.text);
				return "sent";
			},
		},
	});
	expect(await controls.tick()).toBe(true);
	reserve = "suppressed";
	kind = "queued";
	expect(await controls.tick()).toBe(false);
	reserve = "send";
	permitted = false;
	expect(await controls.tick()).toBe(false);
	permitted = true;
	expect(await controls.tick()).toBe(true);
	kind = "stop_unknown";
	expect(await controls.tick()).toBe(true);
	kind = undefined;
	expect(await controls.tick()).toBe(false);
	expect(frames).toEqual([
		"已收到，正在停止上一轮；确认结束后处理本条消息",
		"⏳ 已排队至下一回合。当前任务完成后我会回复。",
		"上一轮停止待核实，本条消息仍在等待",
	]);
});

it("preserves the queue texts for the existing callback and full queue", () => {
	expect(wecomQueuedTextV1(1)).toBe(
		"已排队：第 1 位，前面还有 0 条消息，当前回复结束后按顺序处理",
	);
	expect(wecomQueueFullTextV1(3)).toBe(
		"当前会话已有 3 条消息在排队，请等前面的消息处理后再发送",
	);
	expect(() => wecomQueuedTextV1(0)).toThrow();
});
