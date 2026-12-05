import { expect, it, vi } from "vitest";
import {
	createWecomDeliveryV1,
	type WecomAuthorityV1,
	type WecomAuthorizationPortV1,
	type WecomDeliveryClaimV1,
	type WecomDeliveryStorePortV1,
	type WecomResultFileReferenceV1,
	type WecomSendPortV1,
	wecomQueueTimeoutTextV1,
	wecomReplyTimeoutTextV1,
	wecomRevalidationBackoffMsV1,
	wecomSupplementAcceptedTextV1,
	wecomSupplementFailedTextV1,
} from "./wecom-channel.ts";
import type { WecomAnswerReferenceParserV1 } from "./wecom-reply-media.ts";

/**
 * Core 单元测试用的引用解析替身：识别 `[说明](sandbox:路径)`、`![说明](sandbox:路径)`、
 * `[说明][标签]` 与独占一行的 `[标签]: sandbox:路径` 定义，跳过行内代码。真实的 CommonMark
 * 解析在企微 Adapter 中测试。
 */
const answerReferences: WecomAnswerReferenceParserV1 = (markdown) => {
	const normalize = (path: string) => {
		const value = path.replace(/^\/+/, "");
		return value && !value.includes("..") ? value : null;
	};
	const definitions = new Map<string, string>();
	for (const match of markdown.matchAll(/^\[([^\]]+)\]: sandbox:(\S*)$/gmu))
		definitions.set(match[1] ?? "", match[2] ?? "");
	const found: ReturnType<WecomAnswerReferenceParserV1>[number][] = [];
	for (const match of markdown.matchAll(
		/`[^`]*`|(!?)\[([^\]]*)\](?:\(sandbox:([^)\s]*)\)|\[([^\]]+)\])|^\[[^\]]+\]: sandbox:(\S*)$/gmu,
	)) {
		if (match[0].startsWith("`")) continue;
		const definition = match[5];
		const label = match[4];
		const path =
			definition ?? match[3] ?? (label ? definitions.get(label) : undefined);
		if (path === undefined) continue;
		found.push({
			start: match.index,
			end: match.index + match[0].length,
			kind:
				definition !== undefined ? "definition" : match[1] ? "image" : "link",
			workspaceReference: normalize(path),
			label: match[2] ?? "",
		});
	}
	return found;
};

const boundary = {
	schemaVersion: 1 as const,
	principal: { kind: "user" as const, id: "actor" },
	agentId: "agent",
	channelId: "wecom_bot:channel",
	identityRevision: "i1",
	agentAuthorizationRevision: "a1",
	accessSources: [{ kind: "user" as const, userId: "actor" }],
};
const claim: WecomDeliveryClaimV1 = {
	receiptId: "receipt",
	fence: 1,
	scope: {
		agentId: "agent",
		bindingReference: "binding",
		kind: "wecom_bot",
		senderId: "provider-user",
		peerId: "group",
		conversationType: "group",
		threadId: null,
	},
	actorId: "actor",
	channelRevision: "c1",
	replyHandle: "encrypted",
	replyExpiresAt: "2099-01-01T00:00:00Z",
	taskBoundary: boundary,
	acceptanceStatus: "accepted",
	executionStatus: "completed",
	textDeltas: ["final ", "reply"],
};
const authority: WecomAuthorityV1 = {
	actor: {
		schemaVersion: 1,
		actorId: "actor",
		agentId: "agent",
		channelId: boundary.channelId,
		authorizationRevision: "a1",
		supportsSupplementaryInstruction: false,
		taskBoundary: boundary,
	},
	channelRevision: "c1",
	managementRevision: 1,
};
function fixture() {
	const store = {
		maySendContent: vi.fn(async () => true),
		claim: vi.fn<WecomDeliveryStorePortV1["claim"]>(async () => claim),
		prepare: vi.fn<WecomDeliveryStorePortV1["prepare"]>(async () => true),
		progressMedia: vi.fn<WecomDeliveryStorePortV1["progressMedia"]>(
			async () => true,
		),
		finish: vi.fn(async () => {}),
		defer: vi.fn<WecomDeliveryStorePortV1["defer"]>(async () => {}),
		prepareNotice: vi.fn<WecomDeliveryStorePortV1["prepareNotice"]>(
			async () => "prepared",
		),
	};
	const authorization = {
		authorize: vi.fn<WecomAuthorizationPortV1["authorize"]>(async () => ({
			outcome: "allowed",
			authority,
		})),
	};
	const sender = { send: vi.fn<WecomSendPortV1["send"]>(async () => "sent") };
	return {
		store,
		authorization,
		sender,
		useCase: createWecomDeliveryV1({
			store,
			authorization,
			sender,
			answerReferences,
		}),
	};
}
const pdf: WecomResultFileReferenceV1 = {
	fileId: "result-file-1",
	name: "report.pdf",
	mediaType: "application/pdf",
	sizeBytes: 42,
	workspaceReference: "out/report.pdf",
};
it.each([true, false])(
	"only sends an expired original result to a verified target (%s)",
	async (verified) => {
		const f = fixture();
		const original = {
			...claim,
			replyExpiresAt: "2000-01-01T00:00:00Z",
			answerReady: true,
		};
		f.store.claim.mockResolvedValue(original);
		const resolve = vi.fn(async () => verified);
		Object.assign(f.sender, { resolveActiveCapability: resolve });
		await f.useCase.dispatch();
		expect(resolve).toHaveBeenCalledWith({
			scope: original.scope,
			replyHandle: original.replyHandle,
			channelRevision: original.channelRevision,
			kind: "text",
		});
		if (verified) {
			expect(f.store.prepare).toHaveBeenCalledWith(
				original,
				authority,
				[],
				"active",
			);
			expect(f.sender.send).toHaveBeenCalledExactlyOnceWith({
				scope: original.scope,
				replyHandle: original.replyHandle,
				text: "final reply",
				activeChannelRevision: original.channelRevision,
				revalidate: expect.any(Function),
			});
			expect(f.store.finish).toHaveBeenCalledWith(original, "sent");
		} else {
			expect(f.sender.send).not.toHaveBeenCalled();
			expect(f.store.finish).toHaveBeenCalledWith(original, "expired");
		}
	},
);
it.each([
	["send", "⏩ 已引导至当前运行。随原消息的回复查看结果。"],
	["suppressed", null],
] as const)(
	"settles an accepted native supplement without another answer (%s)",
	async (decision, text) => {
		const f = fixture();
		Object.assign(f.store, { reserveBusyNotice: async () => decision });
		f.store.claim.mockResolvedValue({
			...claim,
			nativeStream: true,
			executionId: "current-execution",
			supplement: { status: "accepted", failureCode: null },
		});
		const outgoing: string[] = [];
		f.sender.send.mockImplementation(async (input) => {
			if ((await input.reserveNativeControl?.()) === "suppressed")
				return "not_sent";
			outgoing.push(input.text);
			return "sent";
		});
		await f.useCase.dispatch();
		expect(outgoing).toEqual(text ? [text] : []);
		expect(f.store.finish).toHaveBeenCalledWith(
			expect.objectContaining({ executionId: "current-execution" }),
			text ? "sent" : "cancelled",
		);
	},
);

it("does not start the supplement cooldown when final preparation fails", async () => {
	const f = fixture();
	const reserve = vi.fn(async () => "send" as const);
	Object.assign(f.store, { reserveBusyNotice: reserve });
	f.store.claim.mockResolvedValue({
		...claim,
		nativeStream: true,
		executionId: "current-execution",
		supplement: { status: "accepted", failureCode: null },
	});
	f.store.prepare.mockResolvedValue(false);
	await f.useCase.dispatch();
	expect(reserve).not.toHaveBeenCalled();
	expect(f.sender.send).not.toHaveBeenCalled();
});

it("records an empty active result without marking a provider acceptance", async () => {
	const f = fixture();
	Object.assign(f.sender, { resolveActiveCapability: async () => true });
	const empty = {
		...claim,
		nativeStream: true as const,
		streamClosed: true,
		answerReady: true,
		textDeltas: [],
	};
	f.store.claim.mockResolvedValue(empty);
	await f.useCase.dispatch();
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(empty, "cancelled");
});

it("does not turn an unconfirmed native supplement into a successful reply", async () => {
	const f = fixture();
	f.store.claim.mockResolvedValue({
		...claim,
		nativeStream: true,
		executionId: "current-execution",
		supplement: { status: "pending", failureCode: null },
	});
	await f.useCase.dispatch();
	expect(f.sender.send).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ text: "补充指令的投递结果待核实，请等待。" }),
	);
});

it.each([true, false])(
	"preserves direction for the original stop notice at cutoff (%s)",
	async (active) => {
		const f = fixture();
		Object.assign(f.sender, { resolveActiveCapability: async () => active });
		f.store.claim.mockResolvedValue({
			...claim,
			nativeStream: true,
			executionStatus: "processing",
			answerReady: false,
			executionStop: "unknown",
			textDeltas: ["尚未发送的正文"],
		});
		await f.useCase.dispatch();
		const direction = active
			? "结果就绪后将在本会话发送"
			: "请到平台查看任务状态或结果";
		expect(f.sender.send).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				text: `本次任务停止待核实。当前回复窗口已结束，${direction}`,
			}),
		);
	},
);

it("preserves a queued original result when its stream closes before the wait deadline", async () => {
	const f = fixture();
	let now = Date.parse("2030-01-01T00:05:00Z");
	const useCase = createWecomDeliveryV1({
		...f,
		answerReferences,
		now: () => new Date(now),
	});
	Object.assign(f.sender, { resolveActiveCapability: async () => true });
	const waiting = {
		...claim,
		nativeStream: true as const,
		executionStatus: "waiting",
		executionId: "original-execution",
		answerReady: false,
		queue: { failureCode: null },
		replyExpiresAt: "2030-01-01T00:05:30Z",
	};
	const completed = {
		...waiting,
		fence: waiting.fence + 1,
		executionStatus: "completed",
		answerReady: true,
		streamClosed: true,
	};
	f.store.claim.mockResolvedValueOnce(waiting).mockResolvedValueOnce(completed);
	await useCase.dispatch();
	now += 90_000; // The original task can still start and finish before the 10 minute wait bound.
	await useCase.dispatch();
	expect(
		f.store.prepare.mock.calls.map(([receipt, , , intent]) => [
			receipt.executionId,
			intent,
		]),
	).toEqual([
		["original-execution", "window_notice"],
		["original-execution", "active"],
	]);
	expect(
		f.sender.send.mock.calls.map(([input]) => [
			input.activeChannelRevision,
			input.text,
		]),
	).toEqual([
		[
			undefined,
			"当前回复窗口已结束，任务继续处理，完成后将在本会话发送最终结果",
		],
		[claim.channelRevision, "final reply"],
	]);
});

it("defers a closed result when its transport disappears during capability lookup", async () => {
	const f = fixture();
	const original = {
		...claim,
		nativeStream: true as const,
		streamClosed: true,
	};
	const recovered = { ...original, fence: original.fence + 1 };
	f.store.claim
		.mockResolvedValueOnce(original)
		.mockResolvedValueOnce(recovered);
	const resolve = vi.fn(async () => true as boolean | "unavailable");
	resolve.mockResolvedValueOnce("unavailable");
	Object.assign(f.sender, { resolveActiveCapability: resolve });
	await f.useCase.dispatch();
	expect(f.store.defer).toHaveBeenCalledWith(original, expect.any(Number));
	expect(f.store.finish).not.toHaveBeenCalled();
	expect(f.sender.send).not.toHaveBeenCalled();
	await f.useCase.dispatch();
	expect(f.sender.send).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			replyHandle: original.replyHandle,
			activeChannelRevision: original.channelRevision,
		}),
	);
	expect(f.store.finish).toHaveBeenCalledExactlyOnceWith(recovered, "sent");
});

it("records a window notice independently of the later active business answer", async () => {
	const f = fixture();
	Object.assign(f.sender, { resolveActiveCapability: async () => true });
	const notice = {
		...claim,
		executionStatus: "processing",
		answerReady: false,
		textDeltas: [],
	};
	const result = {
		...claim,
		answerReady: true,
		streamClosed: true,
		fence: notice.fence + 1,
	};
	f.store.claim.mockResolvedValueOnce(notice).mockResolvedValueOnce(result);
	await f.useCase.dispatch();
	await f.useCase.dispatch();
	expect(f.store.prepare.mock.calls.map((call) => call[3])).toEqual([
		"window_notice",
		"active",
	]);
	expect(
		f.sender.send.mock.calls.map(([call]) => [
			call.activeChannelRevision,
			call.text,
		]),
	).toEqual([
		[undefined, expect.stringContaining("将在本会话发送最终结果")],
		[claim.channelRevision, "final reply"],
	]);
});
it.each([true, false])(
	"keeps the business final when authorization is unavailable at the stream deadline (answer ready: %s)",
	async (answerReady) => {
		const f = fixture();
		const now = new Date("2030-01-01T00:00:00Z");
		const useCase = createWecomDeliveryV1({
			...f,
			answerReferences,
			now: () => now,
		});
		Object.assign(f.sender, { resolveActiveCapability: async () => true });
		const nearExpiry = {
			...claim,
			answerReady,
			replyExpiresAt: "2030-01-01T00:00:20Z",
		};
		f.store.claim.mockResolvedValueOnce(nearExpiry);
		f.authorization.authorize.mockResolvedValueOnce({ outcome: "unavailable" });
		await useCase.dispatch();
		expect(f.store.prepareNotice).toHaveBeenCalledWith(
			nearExpiry,
			"window_notice",
			undefined,
		);
		expect(f.sender.send.mock.calls[0]?.[0].text).not.toContain("final reply");

		const completed = {
			...nearExpiry,
			streamClosed: true,
			answerReady: true,
			fence: nearExpiry.fence + 1,
		};
		f.store.claim.mockResolvedValueOnce(completed);
		await useCase.dispatch();
		expect(
			f.sender.send.mock.calls.map(([input]) => input.activeChannelRevision),
		).toEqual([undefined, claim.channelRevision]);
		expect(f.sender.send.mock.calls[1]?.[0].text).toBe("final reply");
	},
);
it.each(["expired_unaccepted", "unknown", "failed"] as const)(
	"preserves the outcome of an attempted passive final (%s)",
	async (outcome) => {
		const f = fixture();
		Object.assign(f.sender, { resolveActiveCapability: async () => true });
		f.sender.send.mockResolvedValueOnce(outcome);
		await f.useCase.dispatch();
		expect(f.sender.send).toHaveBeenCalledTimes(1);
		expect(f.store.finish).toHaveBeenCalledWith(claim, outcome);
	},
);
it("checks the original boundary and persists sending before producing the external effect", async () => {
	const f = fixture();
	await f.useCase.dispatch();
	expect(f.authorization.authorize).toHaveBeenCalledWith(
		claim.scope,
		"use",
		boundary,
	);
	expect(f.store.prepare).toHaveBeenCalledWith(claim, authority, []);
	expect(f.store.prepare.mock.invocationCallOrder[0]).toBeLessThan(
		f.sender.send.mock.invocationCallOrder[0] ?? 0,
	);
	expect(f.sender.send).toHaveBeenCalledWith({
		scope: claim.scope,
		replyHandle: "encrypted",
		text: "final reply",
		revalidate: expect.any(Function),
	});
	const revalidate = f.sender.send.mock.calls[0]?.[0]?.revalidate;
	expect(await revalidate?.()).toBe(true);
	f.store.maySendContent.mockResolvedValueOnce(false);
	expect(await revalidate?.()).toBe(false);
	f.authorization.authorize.mockResolvedValue({
		outcome: "denied",
		actorId: "actor",
	});
	expect(await revalidate?.()).toBe(false);
	expect(f.store.finish).toHaveBeenCalledWith(
		expect.objectContaining({ receiptId: claim.receiptId }),
		"sent",
	);
});
it("strips result files for a reply method without media and still sends the text (#3229 AC-4)", async () => {
	const f = fixture();
	f.store.claim.mockResolvedValueOnce({
		...claim,
		conversationId: "conversation",
		executionId: "execution",
		textDeltas: ["报告见 [季度报告](sandbox:out/report.pdf)。"],
		media: [pdf],
	});
	await f.useCase.dispatch();
	expect(f.store.prepare).toHaveBeenCalledWith(
		expect.any(Object),
		authority,
		[],
	);
	expect(f.sender.send).toHaveBeenCalledWith({
		scope: claim.scope,
		replyHandle: claim.replyHandle,
		text: "报告见 report.pdf（当前渠道不支持发送文件）。",
		revalidate: expect.any(Function),
	});
	expect(JSON.stringify(f.sender.send.mock.calls)).not.toContain("sandbox:");
	expect(f.store.progressMedia).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
});
it("lists unreferenced result files when the answer itself is empty (#3229)", async () => {
	const f = fixture();
	f.store.claim.mockResolvedValueOnce({
		...claim,
		textDeltas: [],
		media: [{ ...pdf, workspaceReference: null }],
	});
	await f.useCase.dispatch();
	expect(f.sender.send).toHaveBeenCalledWith(
		expect.objectContaining({ text: "report.pdf（当前渠道不支持发送文件）" }),
	);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
});
it("cancels before sending when identity mapping or binding changes", async () => {
	const f = fixture();
	f.authorization.authorize.mockResolvedValue({
		outcome: "allowed",
		authority: {
			...authority,
			actor: { ...authority.actor, actorId: "other" },
		},
	});
	await f.useCase.dispatch();
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.prepare).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(claim, "cancelled");
});
it("defers a prepared but unsubmitted native final with the receipt backoff", async () => {
	const f = fixture();
	const native = { ...claim, nativeStream: true as const };
	f.store.claim.mockResolvedValue(native);
	f.sender.send.mockImplementationOnce(async (input) => {
		f.authorization.authorize.mockResolvedValueOnce({ outcome: "unavailable" });
		expect(await input.authorizeNativeFrame?.("waiting")).toBe("unavailable");
		return "retry_unsubmitted";
	});
	await f.useCase.dispatch();
	expect(f.store.defer).toHaveBeenCalledWith(
		native,
		expect.any(Number),
		"unsubmitted",
	);
	expect(f.store.finish).not.toHaveBeenCalled();
});

it("closes with a fixed notice when only native frame revalidation remains unavailable", async () => {
	const f = fixture();
	let instant = Date.parse("2030-01-01T00:00:00Z");
	const useCase = createWecomDeliveryV1({
		...f,
		answerReferences,
		now: () => new Date(instant),
	});
	const native = {
		...claim,
		fence: 9,
		nativeStream: true as const,
		replyExpiresAt: "2030-01-01T00:00:32Z",
		traceId: "trace-9",
	};
	f.store.claim
		.mockResolvedValueOnce(native)
		.mockResolvedValueOnce({ ...native, fence: 10 });
	const unavailableFrame = async (
		input: Parameters<WecomSendPortV1["send"]>[0],
	) => {
		f.authorization.authorize.mockResolvedValueOnce({ outcome: "unavailable" });
		expect(await input.authorizeNativeFrame?.("final")).toBe("unavailable");
		return "revalidation_unavailable" as const;
	};
	f.sender.send
		.mockImplementationOnce(unavailableFrame)
		.mockImplementationOnce(unavailableFrame);
	f.sender.send.mockImplementationOnce(async (input) => {
		f.authorization.authorize.mockResolvedValueOnce({ outcome: "unavailable" });
		expect(await input.revalidate?.()).toBe(true);
		return "sent";
	});
	await useCase.dispatch();
	expect(f.store.defer).toHaveBeenCalledWith(native, 2_000, "unsubmitted");
	instant += 2_000;
	await useCase.dispatch();
	expect(f.store.defer).toHaveBeenCalledTimes(1);
	expect(f.store.prepareNotice).toHaveBeenCalledWith(
		{ ...native, fence: 10 },
		"window_notice",
		"unsubmitted",
	);
	expect(f.sender.send).toHaveBeenNthCalledWith(
		3,
		expect.objectContaining({
			text: "本次任务执行失败，平台内部错误，反馈时请提供追踪编号 trace-9",
		}),
	);
	expect(f.store.finish).toHaveBeenCalledWith({ ...native, fence: 10 }, "sent");
});

it.each(["verified", "unverified", "revoked"] as const)(
	"checks the original %s active route after an uncertain waiting ACK",
	async (route) => {
		const f = fixture();
		const native = { ...claim, nativeStream: true as const };
		const closed = { ...native, streamClosed: true };
		const capability = vi.fn(async () => route !== "unverified");
		const useCase = createWecomDeliveryV1({
			...f,
			sender: { ...f.sender, resolveActiveCapability: capability },
			answerReferences,
		});
		f.store.claim
			.mockResolvedValueOnce(native)
			.mockResolvedValueOnce(closed)
			.mockResolvedValueOnce(null);
		f.sender.send.mockResolvedValueOnce("stream_ack_unknown");
		await useCase.dispatch();
		expect(f.store.defer).toHaveBeenCalledWith(native, 0, "stream_ack_unknown");
		expect(f.store.finish).not.toHaveBeenCalled();
		expect(capability).not.toHaveBeenCalled();

		if (route === "revoked")
			f.authorization.authorize.mockResolvedValueOnce({ outcome: "denied" });
		await useCase.dispatch();
		expect(await useCase.dispatch()).toBe(false);
		expect(capability).toHaveBeenCalledWith({
			scope: native.scope,
			replyHandle: native.replyHandle,
			channelRevision: native.channelRevision,
			kind: "text",
		});
		if (route === "verified") {
			expect(f.sender.send).toHaveBeenCalledTimes(2);
			expect(f.sender.send).toHaveBeenLastCalledWith(
				expect.objectContaining({
					scope: native.scope,
					replyHandle: native.replyHandle,
					activeChannelRevision: native.channelRevision,
					text: "final reply",
				}),
			);
			expect(f.store.finish).toHaveBeenCalledWith(closed, "sent");
		} else {
			expect(f.sender.send).toHaveBeenCalledTimes(1);
			expect(f.store.finish).toHaveBeenCalledWith(
				closed,
				route === "revoked" ? "cancelled" : "expired",
			);
		}
	},
);

it("retries revalidation with bounded backoff while a dependency is temporarily unavailable (#3377)", async () => {
	const f = fixture();
	f.authorization.authorize.mockResolvedValueOnce({
		outcome: "unavailable",
		actorId: "actor",
	});
	expect(await f.useCase.dispatch()).toBe(true);
	expect(f.store.prepare).not.toHaveBeenCalled();
	expect(f.store.finish).not.toHaveBeenCalled();
	expect(f.sender.send).not.toHaveBeenCalled();
	// 首次退避 1 秒；回执仍由这次领取持有，不放弃也不推进状态。
	expect(f.store.defer).toHaveBeenCalledWith(claim, 1_000);

	expect(await f.useCase.dispatch()).toBe(true);
	expect(f.store.prepare).toHaveBeenCalledTimes(1);
	expect(f.sender.send).toHaveBeenCalledTimes(1);
	expect(f.store.finish).toHaveBeenCalledWith(claim, "sent");
});
it.each([
	[1, 1_000],
	[2, 2_000],
	[3, 4_000],
	[4, 8_000],
	[5, 15_000],
	[40, 15_000],
])(
	"backs off revalidation after claim %i by %i ms (#3377)",
	async (fence, delay) => {
		expect(wecomRevalidationBackoffMsV1(fence)).toBe(delay);
		const f = fixture();
		f.store.claim.mockResolvedValueOnce({ ...claim, fence });
		f.authorization.authorize.mockRejectedValueOnce(
			new Error("directory down"),
		);
		await f.useCase.dispatch();
		expect(f.store.defer).toHaveBeenCalledWith(
			expect.objectContaining({ fence }),
			delay,
		);
		expect(f.sender.send).not.toHaveBeenCalled();
	},
);
it("never defers past the last 30 seconds of the reply lifetime (#3377)", async () => {
	const now = new Date("2030-01-01T00:00:00Z");
	const f = fixture();
	const useCase = createWecomDeliveryV1({
		store: f.store,
		authorization: f.authorization,
		sender: f.sender,
		answerReferences,
		now: () => now,
	});
	f.store.claim.mockResolvedValueOnce({
		...claim,
		fence: 9,
		replyExpiresAt: "2030-01-01T00:00:32Z",
	});
	f.authorization.authorize.mockResolvedValueOnce({ outcome: "unavailable" });
	await useCase.dispatch();
	expect(f.store.defer).toHaveBeenCalledWith(expect.any(Object), 2_000);
});
it.each([
	["a failure notice", { executionStatus: "failed", textDeltas: [] }],
	["a completed answer", {}],
	["an unready answer", { answerReady: false, textDeltas: ["机密半成品"] }],
	["a busy notice", { acceptanceStatus: "busy" as const }],
])(
	"sends a fixed internal-error notice without business content when %s cannot be revalidated before the deadline (#3377 AC-2)",
	async (_name, changes: Partial<WecomDeliveryClaimV1>) => {
		const now = new Date("2030-01-01T00:00:00Z");
		const f = fixture();
		const useCase = createWecomDeliveryV1({
			store: f.store,
			authorization: f.authorization,
			sender: f.sender,
			answerReferences,
			now: () => now,
		});
		f.store.claim.mockResolvedValueOnce({
			...claim,
			...changes,
			fence: 7,
			traceId: "trace-7",
			replyExpiresAt: "2030-01-01T00:00:20Z",
		});
		f.authorization.authorize.mockResolvedValue({ outcome: "unavailable" });
		expect(await useCase.dispatch()).toBe(true);
		expect(f.store.defer).not.toHaveBeenCalled();
		expect(f.store.prepare).not.toHaveBeenCalled();
		expect(f.store.prepareNotice).toHaveBeenCalledTimes(1);
		const input = f.sender.send.mock.calls[0]?.[0];
		expect(input).toEqual({
			scope: claim.scope,
			replyHandle: claim.replyHandle,
			text: "本次任务执行失败，平台内部错误，反馈时请提供追踪编号 trace-7",
			revalidate: expect.any(Function),
		});
		expect(JSON.stringify(input)).not.toMatch(/final|机密|私密/);
		// 复核仍不可用时照常发送；确认撤权或修订变化时不发送。
		expect(await input?.revalidate?.()).toBe(true);
		f.authorization.authorize.mockResolvedValueOnce({ outcome: "denied" });
		expect(await input?.revalidate?.()).toBe(false);
		f.authorization.authorize.mockResolvedValueOnce({
			outcome: "allowed",
			authority: { ...authority, channelRevision: "c2" },
		});
		expect(await input?.revalidate?.()).toBe(false);
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
	},
);
it("falls back to the receipt as trace and cancels the notice when revisions changed (#3377)", async () => {
	const now = new Date("2030-01-01T00:00:00Z");
	const f = fixture();
	const useCase = createWecomDeliveryV1({
		store: f.store,
		authorization: f.authorization,
		sender: f.sender,
		answerReferences,
		now: () => now,
	});
	const late = { ...claim, replyExpiresAt: "2030-01-01T00:00:10Z" };
	f.authorization.authorize.mockResolvedValue({ outcome: "unavailable" });
	f.store.claim.mockResolvedValueOnce(late);
	await useCase.dispatch();
	expect(f.sender.send).toHaveBeenCalledWith(
		expect.objectContaining({
			text: "本次任务执行失败，平台内部错误，反馈时请提供追踪编号 receipt",
		}),
	);
	f.store.claim.mockResolvedValueOnce(late);
	f.store.prepareNotice.mockResolvedValueOnce("changed");
	await useCase.dispatch();
	expect(f.store.finish).toHaveBeenLastCalledWith(late, "cancelled");
	expect(f.sender.send).toHaveBeenCalledTimes(1);
	f.store.claim.mockResolvedValueOnce(late);
	f.store.prepareNotice.mockResolvedValueOnce("stale");
	f.store.finish.mockClear();
	await useCase.dispatch();
	expect(f.store.finish).not.toHaveBeenCalled();
	expect(f.sender.send).toHaveBeenCalledTimes(1);
});
it("cancels a reply when authorization is denied", async () => {
	const f = fixture();
	f.authorization.authorize.mockResolvedValueOnce({
		outcome: "denied",
		actorId: "actor",
	});
	expect(await f.useCase.dispatch()).toBe(true);
	expect(f.store.prepare).not.toHaveBeenCalled();
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(claim, "cancelled");
});
it("does not send with a lost lease and records response loss as unknown without retry", async () => {
	const f = fixture();
	f.store.prepare.mockResolvedValueOnce(false);
	await f.useCase.dispatch();
	expect(f.sender.send).not.toHaveBeenCalled();
	f.sender.send.mockRejectedValue(new Error("response lost"));
	await f.useCase.dispatch();
	expect(f.sender.send).toHaveBeenCalledTimes(1);
	expect(f.store.finish).toHaveBeenCalledWith(claim, "unknown");
});
it("does not send expired or oversized replies", async () => {
	const f = fixture();
	f.store.claim
		.mockResolvedValueOnce({ ...claim, replyExpiresAt: "2000-01-01T00:00:00Z" })
		.mockResolvedValueOnce({ ...claim, textDeltas: ["x".repeat(20481)] });
	await f.useCase.dispatch();
	await f.useCase.dispatch();
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "expired");
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "failed");
});
it("cancels when the pinned Connection fact changes before delivery", async () => {
	const fact = {
		schemaVersion: 1 as const,
		providerId: claim.scope.senderId,
		bindingReference: claim.scope.bindingReference,
		senderId: claim.actorId,
		authorizationReference: "opaque-grant-ref",
		authorizationRevision: "auth-r1",
		grantRevision: "grant-r1",
		revocationRevision: "revoke-r1",
		expiresAt: "2099-01-01T00:00:00.000Z",
	};
	const f = fixture();
	f.store.claim.mockResolvedValueOnce({
		...claim,
		connectionAuthorizationFact: fact,
	});
	f.authorization.authorize.mockResolvedValue({
		outcome: "allowed",
		authority: { ...authority, connectionAuthorizationFact: fact },
	});
	await f.useCase.dispatch();
	const revalidate = f.sender.send.mock.calls[0]?.[0]?.revalidate;
	f.authorization.authorize.mockResolvedValue({
		outcome: "allowed",
		authority: {
			...authority,
			connectionAuthorizationFact: { ...fact, grantRevision: "grant-r2" },
		},
	});
	expect(await revalidate?.()).toBe(false);
});

async function sentFor(changes: Partial<WecomDeliveryClaimV1>) {
	const f = fixture();
	f.store.claim.mockResolvedValueOnce({ ...claim, ...changes });
	await f.useCase.dispatch();
	return { f, input: f.sender.send.mock.calls[0]?.[0] };
}

it.each<[textDeltas: string[], expected: string]>([
	[["<Th", "ink>私有</th", "ink>答案🙂"], "答案🙂"],
	[
		["前文<Th", "InK>隔离样本</think>正文🙂<thought>隐藏</THOUGHT>尾段"],
		"前文正文🙂尾段",
	],
	[["前文\n  ", "<Th", "ink>隔离样本", "</think>正文"], "前文\n  正文"],
	[["İstanbul<Th", "InK>隔离样本</think>正文"], "İstanbul正文"],
	[["前文</th", "ink> <think>隔离样本</think>后文"], "前文后文"],
	[["前文</think> <Th", "InK>隔离样本</think>正文"], "前文正文"],
	[
		[
			"前文<think>外层样本甲<think>内层样本乙",
			"</think>外层样本丙",
			"</think>后文",
		],
		"前文后文",
	],
	[
		[
			"前文<think>外层样本甲<thought>内层样本乙",
			"</thought>外层样本丙",
			"</think>后文",
		],
		"前文后文",
	],
	[
		[
			"前文<think>外层样本甲<thought>内层样本乙",
			"</think>相交样本丙",
			"</thought>后文",
		],
		"前文后文",
	],
	[["前文<think>外层样本<think>内层样本", "</think>仍待闭合"], "前文仍待闭合"],
	[["前文<think>外层\n<thought>内层", "</think>相交样本丙"], "前文"],
	[
		[
			"前文<tool_call>工具样本<think>外层\n<thought>内层",
			"</think></tool_call>后文",
		],
		"前文后文",
	],
	[
		['前文<think>外层\n<thought type="sample">内层</thought>', "</think>后文"],
		"前文后文",
	],
	[["前文<think>外层\n<thought/>内层", "</think>后文"], "前文后文"],
	[['前文<THINK source="a>b">隐藏<reaſoning/>仍隐藏</thinK >后文'], "前文后文"],
	[
		["前文<think>隐藏<THINK source='a>b'>内层</think >仍隐藏</think>后文"],
		"前文后文",
	],
	[
		["前文<think>隐藏<THINK source='a>b'>内层</think >已知普通尾段"],
		"前文已知普通尾段",
	],
	[['前文\n<thought source="a>b"/>后文'], "前文\n后文"],
	[["前文<reaſoning>合成样本</reasoning>后文"], "前文后文"],
	[
		[
			'前文<think>外层\n<thought type="sample">内层',
			"</think>隐藏尾段",
			"</thought>后文",
		],
		"前文后文",
	],
	[
		["前文<think>外层\n<thought>内层", "</think>隐藏尾段", "</thought >后文"],
		"前文后文",
	],
	[
		["前文<think>思考开头", '</think mode="sample">隐藏尾段', "</think>后文"],
		"前文后文",
	],
	[["前文<think>思考开头", "</think/>隐藏尾段", "</think>后文"], "前文后文"],
	[
		['前文 <thought note="字面说明 ', "<think>隐藏样本</think>后文"],
		'前文 <thought note="字面说明 后文',
	],
	[
		["前文 <thought note='字面说明 ", "<think>隐藏样本</think>后文"],
		"前文 <thought note='字面说明 后文",
	],
	[
		['前文示例 <think note="a>\n<thought>">', "普通后文</thought>后文"],
		"前文示例 普通后文后文",
	],
	[["前文示例 <think note='a>\n<thought>'>", "普通后文"], "前文示例 普通后文"],
	[
		['前文 </think mode="sample"> </think/> 后文'],
		'前文 </think mode="sample"> </think/> 后文',
	],
	[['前文\n<think note="x>隐藏', "</think>后文"], "前文"],
	[["前文\n  <think note='x>隐藏"], "前文"],
	[
		['前文\n<thought note="a>b" 字面后文'],
		'前文\n<thought note="a>b" 字面后文',
	],
	[
		["前文\n<thought note='a>b' suffix=\"字面后文"],
		"前文\n<thought note='a>b' suffix=\"字面后文",
	],
	[
		["前文\n<think>思考样本</think>", '<thought note="x>字面后文'],
		'前文\n<thought note="x>字面后文',
	],
	[
		["前文\n<tool_call>工具</tool_call>", '<thought note="x>字面后文'],
		'前文\n<thought note="x>字面后文',
	],
	[["前文\n<think>思考样本</think>", "<thought>普通后文"], "前文\n普通后文"],
	[
		["前文\n<tool_call>工具</tool_call>", "<thought>普通后文"],
		"前文\n普通后文",
	],
	[['前文<think>外层\n<thought note="x>内层', "</think>隐藏尾段"], "前文"],
	[
		[
			'前文<tool_call>工具<think>外层\n<thought note="x>内层',
			"</think></tool_call>后文",
		],
		"前文后文",
	],
	[
		["前文<think>思考开头", '</think note="</think>">隐藏尾段', "</think>后文"],
		"前文后文",
	],
	[
		['前文 </think note="<think>字面</think>"> 后文'],
		'前文 </think note="<think>字面</think>"> 后文',
	],
	[
		['前文\n<thought note="<think>字面</think>" 普通后文'],
		'前文\n<thought note="<think>字面</think>" 普通后文',
	],
	[
		["前文<think>思考开头", '</think note="</think>"隐藏尾段', "</think>后文"],
		"前文后文",
	],
	[[`前文\n<thought a="a>b" note='x>隐藏`], "前文"],
	[['前文<tool_call>工具</tool_call>\n<thought note="x>隐藏'], "前文"],
	[['前文<think>隐藏</think>\n<thought note="x>隐藏'], "前文"],
	[
		[
			"前文 <thought isn't a tag ",
			"<think>隐藏样本</think>",
			" user's 正常后文",
		],
		"前文 <thought isn't a tag  user's 正常后文",
	],
	[
		[
			"前文<think>隐藏开头",
			"</thought isn't a tag ",
			"</think>",
			" user's 正常后文",
		],
		"前文 user's 正常后文",
	],
	[
		["前文 </think note=示例", "，接下来是第二段清楚的正文。"],
		"前文 </think note=示例，接下来是第二段清楚的正文。",
	],
	[
		['前文 </think source = "样本"', "普通后文，明天温度继续上升。"],
		'前文 </think source = "样本"普通后文，明天温度继续上升。',
	],
	[
		[
			"前文<think>隐藏",
			"</thought data-note = '示例</think>’'>隐藏尾段",
			"</think>后文",
		],
		"前文后文",
	],
	[['前文<think a·b="sample">思考样本', "</think>后文"], "前文后文"],
	[["前文<think a‿b='sample'>思考样本", "</think>后文"], "前文后文"],
	[
		[
			"前文<think>隐藏",
			'</thought a·b="示例</think>">隐藏尾段',
			"</think>后文",
		],
		"前文后文",
	],
	[
		[
			"前文<think>隐藏",
			"</thought a‿b='示例</think>'>隐藏尾段",
			"</think>后文",
		],
		"前文后文",
	],
	[["前文<think \uD801", '\uDC00="sample">隐藏', "</think>后文"], "前文后文"],
	[['前文<think a\u{EFFFF}="sample">隐藏</think>后文'], "前文后文"],
	[
		['前文<think \u{F0000}="sample">字面后文'],
		'前文<think \u{F0000}="sample">字面后文',
	],
	[
		['前文<think \u0345a="sample">字面后文'],
		'前文<think \u0345a="sample">字面后文',
	],
	[
		[
			'前文<think a\u16801="sample" \u1680="second" data=\uFEFF"third">隐藏</think>后文',
		],
		"前文后文",
	],
	[
		[
			"前文<think>隐藏",
			'</thought \u1680="示例</think>">隐藏尾段',
			"</think>后文",
		],
		"前文后文",
	],
	...[16, 64, 256].map<[string[], string]>((count) => [
		[
			"前文<think",
			Array.from({ length: count }, (_, index) => ` note-${index}="示例"`).join(
				"",
			),
			">隐藏</think>后文",
		],
		"前文后文",
	]),
	[["前文<think>隔离样本", "</think>正文"], "前文正文"],
	[["请使用 <think> 标签", "说明规则"], "请使用 标签说明规则"],
	[["请使用 <th", "reshold> 参数"], "请使用 <threshold> 参数"],
	[["请使用 <think> 标签"], "请使用 标签"],
	[["甲\n<思考>隐藏</思考>乙\n<thought>未结束"], "甲\n乙"],
	[["甲 <TOOL_CALL>隐藏</tool_call>乙"], "甲 乙"],
	[
		[
			"<ns:function_calls><function name=demo>私有</function></ns:function_calls>答案",
		],
		"答案",
	],
	[["第一段\n<function name=demo>私有</function>第二段"], "第一段\n第二段"],
	[["甲\nprocess_manage<arg_key>私有\n乙"], "甲\n乙"],
	[[`<think>${"长".repeat(7_000)}</think>答案`], "答案"],
])(
	"sends the cleaned authoritative answer for a native stream",
	async (textDeltas, expected) => {
		const { f, input } = await sentFor({ textDeltas, nativeStream: true });
		expect(input?.text).toBe(expected);
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
	},
);

const crossingReasoning = "<think>外层\n<thought>内层</think>";

it.each([
	...[
		"tool_call",
		"tool_calls",
		"tool_result",
		"function_call",
		"function_calls",
		"toolcall",
	].map(
		(tag) =>
			[
				`completed ${tag}`,
				`前文<ns:${tag} role="sample">工具样本${crossingReasoning}</ns:${tag}>后文`,
				"前文后文",
			] as const,
	),
	[
		"completed named function",
		`前文. <function name="sample">工具样本${crossingReasoning}</function>后文`,
		"前文.后文",
	],
	[
		"attributed inner pair",
		'前文<think>外层\n<thought type="sample">内层</thought></think>后文',
		"前文后文",
	],
	[
		"attributed inner pair with a quoted angle",
		'前文<think>外层\n<thought type="a>b">内层</thought></think>后文',
		"前文后文",
	],
	[
		"a quoted attribute containing a line that looks like a tag",
		'前文<think>外层\n<thought type="a>b\n<thought>">内层</thought></think>后文',
		"前文后文",
	],
	[
		"self-closing inner marker",
		"前文<think>外层\n<thought/>内层</think>后文",
		"前文后文",
	],
	[
		"attributed unclosed line marker",
		'前文<think>外层\n<thought type="sample">内层</think>隐藏尾段',
		"前文",
	],
	[
		"visible unclosed reasoning line",
		"前文<think>隐藏</think>后文\n<thought>隐藏尾段",
		"前文后文",
	],
	[
		"orphan reasoning tags",
		"前文<think>隐藏</think> 请使用 <thought> 标签</reasoning> 后文",
		"前文 请使用 标签后文",
	],
	["orphan tool close", "前文<think>隐藏</think></tool_call> 后文", "前文后文"],
	[
		"unclosed tool block",
		"前文<think>隐藏</think>后文\n<tool_calls>工具样本",
		"前文后文",
	],
	[
		"tool argument opener",
		"前文<think>隐藏</think>\nprocess_manage<arg_key>工具样本\n后文",
		"前文\n后文",
	],
	[
		"tool argument closer",
		"前文<think>隐藏</think>\n工具样本</arg_value>\n后文",
		"前文\n后文",
	],
	[
		"unmasked crossing after completed tool",
		`前文<tool_call>工具样本</tool_call>${crossingReasoning}隐藏尾段`,
		"前文",
	],
	[
		"a covered boundary followed by a tool",
		`前文${crossingReasoning}<tool_call>工具样本</tool_call>隐藏尾段`,
		"前文",
	],
	[
		"a tool-covered boundary followed by an unclosed boundary",
		`前文<tool_call>${crossingReasoning}</tool_call>中段${crossingReasoning}隐藏尾段`,
		"前文中段",
	],
] as const)(
	"preserves completion cleaning with %s and reasoning ranges",
	async (_name, text, expected) => {
		const { f, input } = await sentFor({
			textDeltas: [text],
			nativeStream: true,
		});
		expect(input?.text).toBe(expected);
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
	},
);

it("fails a completed answer beyond the reply bound", async () => {
	const { f } = await sentFor({
		nativeStream: true,
		textDeltas: ["x".repeat(20_481)],
	});
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "failed");
});

// #3077、#3377：回答在有效期内没有就绪时，Store 在最后 30 秒领取，Core 保留已有回答、附固定超时提示
// 并以 finish=true 定稿，不附思考过程与结果文件。
it("finalizes an unready reply with the answer so far and the timeout notice (#3377)", async () => {
	const media = [pdf];
	const { f, input } = await sentFor({
		answerReady: false,
		executionStatus: "processing",
		textDeltas: ["已经", "写好的部分 [报告](sandbox:out/report.pdf)"],
		media,
	});
	expect(f.store.prepare).toHaveBeenCalledWith(
		expect.any(Object),
		authority,
		[],
		"window_notice",
	);
	expect(input).toEqual({
		scope: claim.scope,
		replyHandle: claim.replyHandle,
		text: `已经写好的部分 report.pdf（未发布）\n\n${wecomReplyTimeoutTextV1}`,
		revalidate: expect.any(Function),
	});
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
});
it.each([
	["前文<think>隔离样本", "仍待闭合"],
	["前文<think>外层样本<think>内层样本", "</think>仍待闭合"],
	["前文<think>外层样本<thought>相交样本", "</think>仍待闭合"],
	['前文<think>外层\n<thought type="sample">内层', "</think>隐藏尾段"],
])(
	"uses only the acknowledged native stream text when closing the window",
	async (initial, continuation) => {
		const { input } = await sentFor({
			answerReady: false,
			executionStatus: "processing",
			nativeStream: true,
			textDeltas: [initial, continuation],
		});
		expect(input).toMatchObject({
			text: wecomReplyTimeoutTextV1,
			appendToAcceptedStream: true,
		});
	},
);
it("sends only the timeout notice when nothing has been answered yet (#3077)", async () => {
	const { input } = await sentFor({
		answerReady: false,
		executionStatus: "processing",
		textDeltas: [],
	});
	expect(input?.text).toBe(wecomReplyTimeoutTextV1);
});
it("cuts a long unready answer at a code point so the timeout notice always fits (#3377)", async () => {
	const { input } = await sentFor({
		answerReady: false,
		executionStatus: "processing",
		textDeltas: ["答".repeat(8000)],
		answerTooLong: true,
	});
	const text = input?.text ?? "";
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(20480);
	expect(
		text.endsWith(`（回答较长，已截断）\n\n${wecomReplyTimeoutTextV1}`),
	).toBe(true);
	expect(text.startsWith("答答")).toBe(true);
});
it.each([
	["a ready answer", { answerReady: true }],
	["a claim without the readiness field", {}],
	["a busy receipt", { answerReady: false, acceptanceStatus: "busy" as const }],
])(
	"keeps the existing text for %s (#3077)",
	async (_name, changes: Partial<WecomDeliveryClaimV1>) => {
		const { input } = await sentFor(changes);
		expect(input?.text).toBe(
			changes.acceptanceStatus === "busy"
				? "Agent 正忙，请稍后重试"
				: "final reply",
		);
	},
);
it("still records an expired unready reply as expired without sending (#3077)", async () => {
	const f = fixture();
	f.store.claim.mockResolvedValueOnce({
		...claim,
		answerReady: false,
		replyExpiresAt: "2000-01-01T00:00:00Z",
	});
	await f.useCase.dispatch();
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "expired");
});

// #3184：新建会话与会话不可用的固定文案，不调用 Agent，也不附带思考过程。
it.each([
	[
		"starts a new conversation",
		{
			acceptanceStatus: "new_conversation",
			executionStatus: null,
			textDeltas: [],
		},
		"已开始新会话",
	],
	[
		"rejects a message to an unavailable conversation",
		{ acceptanceStatus: "unavailable", executionStatus: null, textDeltas: [] },
		"当前会话不可用，发送 /new 开始新会话",
	],
	[
		"guides a failed execution whose conversation became unavailable",
		{
			executionStatus: "failed",
			textDeltas: [],
			conversationUnavailable: true,
		},
		"本次任务执行失败，当前会话不可用，发送 /new 开始新会话",
	],
	[
		"explains an unclassified failure as an internal error with its trace",
		{ executionStatus: "failed", textDeltas: [], traceId: "trace-1" },
		"本次任务执行失败，平台内部错误，反馈时请提供追踪编号 trace-1",
	],
] as const)("%s with its fixed reply (#3184)", async (_name, change, text) => {
	const f = fixture();
	f.store.claim.mockResolvedValueOnce({ ...claim, ...change });
	await f.useCase.dispatch();
	expect(f.sender.send).toHaveBeenCalledWith(expect.objectContaining({ text }));
	expect(f.store.finish).toHaveBeenCalledWith(
		expect.objectContaining({ receiptId: claim.receiptId }),
		"sent",
	);
});

// #3227：入站媒体不调用 Agent 时按原因回复固定说明，不附带思考过程，也不带结果文件。
it.each([
	[
		{ reason: "too_large", maxBytes: 20 * 1024 * 1024 },
		"文件超过 20 MB，未发送给 Agent",
	],
	[
		{ reason: "too_large", maxBytes: 10_485_760 + 524_288 },
		"文件超过 10.5 MB，未发送给 Agent",
	],
	[{ reason: "too_large", maxBytes: 4096 }, "文件超过 4 KB，未发送给 Agent"],
	[
		{ reason: "unsupported_type", maxBytes: null },
		"不支持该文件类型，未发送给 Agent",
	],
	[
		{ reason: "expired", maxBytes: null },
		"文件下载地址已过期，未发送给 Agent，请重新发送",
	],
	[
		{ reason: "failed", maxBytes: null },
		"文件接收失败，未发送给 Agent，请重新发送",
	],
	[
		{ reason: "unsupported_channel", maxBytes: null },
		"当前渠道不支持接收图片、文件、语音或视频，未发送给 Agent",
	],
] as const)(
	"replies %j with its fixed media rejection text (#3227)",
	async (mediaRejection, text) => {
		const f = fixture();
		f.store.claim.mockResolvedValueOnce({
			...claim,
			acceptanceStatus: "media_rejected",
			executionStatus: null,
			textDeltas: [],
			mediaRejection,
		});
		await f.useCase.dispatch();
		expect(f.sender.send).toHaveBeenCalledWith({
			scope: claim.scope,
			replyHandle: "encrypted",
			text,
			revalidate: expect.any(Function),
		});
		expect(f.store.finish).toHaveBeenCalledWith(
			expect.objectContaining({ receiptId: claim.receiptId }),
			"sent",
		);
	},
);

// #3229：长连接出站媒体（工程 Spec §14.2.3「长连接出站」）。
const mebibyte = 1024 * 1024;
const png: WecomResultFileReferenceV1 = {
	fileId: "file-png",
	name: "chart.png",
	mediaType: "image/png",
	sizeBytes: 2048,
	workspaceReference: "out/chart.png",
};
const mp4: WecomResultFileReferenceV1 = {
	fileId: "file-mp4",
	name: "demo.mp4",
	mediaType: "video/mp4",
	sizeBytes: 4 * mebibyte,
	workspaceReference: "out/demo.mp4",
};
const acpImage: WecomResultFileReferenceV1 = {
	fileId: "file-acp",
	name: "image-1.gif",
	mediaType: "image/gif",
	sizeBytes: 64,
	workspaceReference: null,
};
function mediaFixture(
	plan: NonNullable<WecomSendPortV1["planMedia"]> = async ({ files }) =>
		files.map(() => "send"),
) {
	const f = fixture();
	const sender = {
		send: f.sender.send,
		planMedia: vi.fn<NonNullable<WecomSendPortV1["planMedia"]>>(plan),
		sendMedia: vi.fn<NonNullable<WecomSendPortV1["sendMedia"]>>(
			async () => "sent",
		),
	};
	return {
		...f,
		sender,
		useCase: createWecomDeliveryV1({
			store: f.store,
			authorization: f.authorization,
			sender,
			answerReferences,
		}),
	};
}
const mediaClaim = (
	answer: string,
	media: readonly WecomResultFileReferenceV1[],
): WecomDeliveryClaimV1 => ({
	...claim,
	conversationId: "conversation-1",
	executionId: "execution-1",
	textDeltas: [answer],
	media,
});

it.each([true, false])(
	"applies the byte ceiling after verified file references are rewritten (%s fits)",
	async (fits) => {
		const f = mediaFixture();
		const file = {
			...pdf,
			workspaceReference: `out/${"long/".repeat(55)}report.pdf`,
		};
		const prefix = "答".repeat(fits ? 6_800 : 6_830);
		const answer = `${prefix} [报告](sandbox:${file.workspaceReference})`;
		expect(Buffer.byteLength(answer)).toBeGreaterThan(20_480);
		f.store.claim.mockResolvedValueOnce({
			...mediaClaim(answer, [file]),
			nativeStream: true,
		});
		await f.useCase.dispatch();
		if (fits) {
			expect(f.sender.send.mock.calls[0]?.[0].text).toBe(
				`${prefix} report.pdf（见下方文件）`,
			);
			expect(f.sender.sendMedia).toHaveBeenCalledTimes(1);
		} else {
			expect(f.sender.send).not.toHaveBeenCalled();
			expect(f.sender.sendMedia).not.toHaveBeenCalled();
			expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "failed");
		}
	},
);

it("AC-1: sends PNG, PDF and MP4 after the text in reference order (#3229)", async () => {
	const f = mediaFixture();
	// 事件顺序与引用顺序不同；ACP image 没有引用顺序，排在后面。
	f.store.claim.mockResolvedValueOnce({
		...mediaClaim(
			"视频 [演示](sandbox:out/demo.mp4)，图表 ![趋势](sandbox:/out/chart.png)，报告 [季度报告](sandbox:out/report.pdf)。",
			[acpImage, pdf, png, mp4],
		),
	});
	await f.useCase.dispatch();
	const kinds = [
		{ ...mp4, kind: "video" },
		{ ...png, kind: "image" },
		{ ...pdf, kind: "file" },
		{ ...acpImage, kind: "image" },
	];
	expect(f.sender.planMedia).toHaveBeenCalledWith({
		scope: claim.scope,
		replyHandle: claim.replyHandle,
		files: kinds,
	});
	expect(f.store.prepare).toHaveBeenCalledWith(
		expect.any(Object),
		authority,
		kinds,
	);
	const text =
		"视频 demo.mp4（见下方文件），图表 chart.png（见下方文件），报告 report.pdf（见下方文件）。\n\nimage-1.gif（见下方文件）";
	expect(f.sender.send).toHaveBeenCalledWith({
		scope: claim.scope,
		replyHandle: claim.replyHandle,
		text,
		revalidate: expect.any(Function),
	});
	expect(f.sender.sendMedia.mock.calls.map(([input]) => input.file)).toEqual(
		kinds,
	);
	expect(f.sender.sendMedia).toHaveBeenCalledWith({
		scope: claim.scope,
		replyHandle: claim.replyHandle,
		file: kinds[0],
		source: {
			actorId: claim.actorId,
			conversationId: "conversation-1",
			executionId: "execution-1",
		},
		revalidate: expect.any(Function),
	});
	// 文本先于媒体；每个媒体先记录发送意图，再发送，再记录结果。
	const textOrder = f.sender.send.mock.invocationCallOrder[0] ?? 0;
	expect(textOrder).toBeLessThan(
		f.sender.sendMedia.mock.invocationCallOrder[0] ?? 0,
	);
	expect(f.store.progressMedia.mock.calls.map(([, i, s]) => [i, s])).toEqual([
		[0, "sending"],
		[0, "sent"],
		[1, "sending"],
		[1, "sent"],
		[2, "sending"],
		[2, "sent"],
		[3, "sending"],
		[3, "sent"],
	]);
	expect(f.store.progressMedia.mock.invocationCallOrder[0]).toBeLessThan(
		f.sender.sendMedia.mock.invocationCallOrder[0] ?? 0,
	);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
});

it("AC-2: does not send files beyond WeCom limits and names the reason without sandbox: (#3229)", async () => {
	const f = mediaFixture(async ({ files }) =>
		files.map((file) =>
			file.fileId === "file-type"
				? "unsupported_type"
				: file.fileId === "file-rate"
					? "rate_limited"
					: "send",
		),
	);
	const big = {
		...pdf,
		fileId: "file-big",
		name: "big.pdf",
		sizeBytes: 20 * mebibyte + 1,
		workspaceReference: "out/big.pdf",
	};
	const tiny = {
		...pdf,
		fileId: "file-tiny",
		name: "tiny.txt",
		mediaType: "text/plain",
		sizeBytes: 4,
		workspaceReference: "out/tiny.txt",
	};
	const typed = {
		...pdf,
		fileId: "file-type",
		name: "app.exe",
		mediaType: "application/x-msdownload",
		workspaceReference: "out/app.exe",
	};
	const limited = {
		...pdf,
		fileId: "file-rate",
		name: "late.pdf",
		workspaceReference: "out/late.pdf",
	};
	// 超过 10MB 的 PNG 不能作为图片，按不超过 20MB 的普通文件发送。
	const largeImage = {
		...png,
		fileId: "file-large-image",
		name: "large.png",
		sizeBytes: 12 * mebibyte,
		workspaceReference: "out/large.png",
	};
	f.store.claim.mockResolvedValueOnce(
		mediaClaim(
			[
				"[大](sandbox:out/big.pdf) [小](sandbox:out/tiny.txt) [类型](sandbox:out/app.exe)",
				"[频率](sandbox:out/late.pdf) [大图](sandbox:out/large.png) [缺失](sandbox:out/missing.csv)",
				"[越界](sandbox:../secret) 再看 [引用][r] 和 `[代码](sandbox:out/code.txt)`",
				"",
				"[r]: sandbox:out/report.pdf",
				"",
			].join("\n"),
			[big, tiny, typed, limited, largeImage, pdf],
		),
	);
	await f.useCase.dispatch();
	expect(
		f.sender.planMedia.mock.calls[0]?.[0].files.map((file) => [
			file.fileId,
			file.kind,
		]),
	).toEqual([
		["file-type", "file"],
		["file-rate", "file"],
		["file-large-image", "file"],
		["result-file-1", "file"],
	]);
	const text = f.sender.send.mock.calls[0]?.[0].text ?? "";
	expect(text).toBe(
		[
			"big.pdf（超出企微限制，未发送） tiny.txt（超出企微限制，未发送） app.exe（类型不支持，未发送）",
			"late.pdf（超出企微发送频率限制，未发送） large.png（见下方文件） missing.csv（未发布）",
			"越界（未发布） 再看 report.pdf（见下方文件） 和 `[代码](sandbox:out/code.txt)`",
			"",
			"",
		].join("\n"),
	);
	// 代码中的内容不是引用，保持原样；其余回答不再出现 sandbox:。
	expect(text.replace("`[代码](sandbox:out/code.txt)`", "")).not.toContain(
		"sandbox:",
	);
	expect(
		f.sender.sendMedia.mock.calls.map(([input]) => input.file.fileId),
	).toEqual(["file-large-image", "result-file-1"]);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
});

it("AC-2: sends at most ten files per reply (#3229)", async () => {
	const f = mediaFixture();
	const files = Array.from({ length: 11 }, (_, index) => ({
		...pdf,
		fileId: `file-${index}`,
		name: `f${index}.pdf`,
		workspaceReference: null,
	}));
	f.store.claim.mockResolvedValueOnce(mediaClaim("见附件", files));
	await f.useCase.dispatch();
	expect(f.sender.planMedia.mock.calls[0]?.[0].files).toHaveLength(10);
	expect(f.sender.send.mock.calls[0]?.[0].text).toContain(
		"f10.pdf（超出企微限制，未发送）",
	);
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(10);
});

it("AC-2: counts only sendable files toward the ten-file limit (#3229)", async () => {
	const f = mediaFixture();
	const oversized = {
		...pdf,
		fileId: "file-big",
		name: "big.pdf",
		sizeBytes: 20 * mebibyte + 1,
		workspaceReference: null,
	};
	const files = Array.from({ length: 10 }, (_, index) => ({
		...pdf,
		fileId: `file-${index}`,
		name: `f${index}.pdf`,
		workspaceReference: null,
	}));
	f.store.claim.mockResolvedValueOnce(
		mediaClaim("见附件", [oversized, ...files]),
	);
	await f.useCase.dispatch();
	expect(f.sender.planMedia.mock.calls[0]?.[0].files).toHaveLength(10);
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(10);
	expect(f.sender.send.mock.calls[0]?.[0].text).toContain(
		"big.pdf（超出企微限制，未发送）",
	);
});

it.each([
	["fails", "failed" as const],
	["loses the ACK", "unknown" as const],
])(
	"AC-3: records unknown when a media reply %s after the text was accepted (#3229)",
	async (_name, outcome) => {
		const f = mediaFixture();
		f.sender.sendMedia
			.mockResolvedValueOnce("sent")
			.mockResolvedValueOnce(outcome);
		f.store.claim.mockResolvedValueOnce(
			mediaClaim("[a](sandbox:out/chart.png) [b](sandbox:out/report.pdf)", [
				png,
				pdf,
			]),
		);
		await f.useCase.dispatch();
		expect(f.store.progressMedia.mock.calls.map(([, i, s]) => [i, s])).toEqual([
			[0, "sending"],
			[0, "sent"],
			[1, "sending"],
			[1, outcome],
		]);
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "unknown");
	},
);

it("AC-3: treats a thrown media send as unknown and keeps going (#3229)", async () => {
	const f = mediaFixture();
	f.sender.sendMedia.mockRejectedValueOnce(new Error("lost"));
	f.store.claim.mockResolvedValueOnce(
		mediaClaim("[a](sandbox:out/chart.png) [b](sandbox:out/report.pdf)", [
			png,
			pdf,
		]),
	);
	await f.useCase.dispatch();
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(2);
	expect(f.store.progressMedia).toHaveBeenCalledWith(
		expect.any(Object),
		0,
		"unknown",
	);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "unknown");
});

it.each([
	["failed", "failed"],
	["unknown", "unknown"],
] as const)(
	"AC-3: does not send media when the text is %s (#3229)",
	async (textStatus, finalStatus) => {
		const f = mediaFixture();
		f.sender.send.mockResolvedValueOnce(textStatus);
		f.store.claim.mockResolvedValueOnce(
			mediaClaim("[a](sandbox:out/chart.png)", [png]),
		);
		await f.useCase.dispatch();
		expect(f.sender.sendMedia).not.toHaveBeenCalled();
		expect(f.store.progressMedia).not.toHaveBeenCalled();
		expect(f.store.finish).toHaveBeenCalledWith(
			expect.any(Object),
			finalStatus,
		);
	},
);

it("AC-3: never starts a media send the Store no longer allows (#3229)", async () => {
	const f = mediaFixture();
	f.store.progressMedia
		.mockResolvedValueOnce(true)
		.mockResolvedValueOnce(true)
		.mockResolvedValueOnce(false);
	f.store.claim.mockResolvedValueOnce(
		mediaClaim("[a](sandbox:out/chart.png) [b](sandbox:out/report.pdf)", [
			png,
			pdf,
		]),
	);
	await f.useCase.dispatch();
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(1);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "unknown");
});

it("AC-5: stops sending media after authorization is revoked (#3229)", async () => {
	const f = mediaFixture();
	f.sender.sendMedia.mockImplementationOnce(async () => {
		f.authorization.authorize.mockResolvedValue({
			outcome: "denied",
			actorId: "actor",
		});
		return "sent";
	});
	f.store.claim.mockResolvedValueOnce(
		mediaClaim("[a](sandbox:out/chart.png) [b](sandbox:out/report.pdf)", [
			png,
			pdf,
		]),
	);
	await f.useCase.dispatch();
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(1);
	expect(f.store.progressMedia.mock.calls.map(([, i, s]) => [i, s])).toEqual([
		[0, "sending"],
		[0, "sent"],
	]);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "unknown");
});

it("leaves the reply claimable when media planning is temporarily unavailable (#3229)", async () => {
	const f = mediaFixture(async () => {
		throw new Error("limits unavailable");
	});
	f.store.claim.mockResolvedValueOnce(
		mediaClaim("[a](sandbox:out/chart.png)", [png]),
	);
	expect(await f.useCase.dispatch()).toBe(true);
	expect(f.store.prepare).not.toHaveBeenCalled();
	expect(f.store.finish).not.toHaveBeenCalled();
	expect(f.sender.send).not.toHaveBeenCalled();
});

it.each([
	["a planner without a sender", { planMedia: true, sendMedia: false }],
	["a claim without its execution", { planMedia: true, sendMedia: true }],
])("declares media unsupported for %s (#3229)", async (name, capabilities) => {
	const f = mediaFixture();
	const sender = {
		send: f.sender.send,
		...(capabilities.planMedia ? { planMedia: f.sender.planMedia } : {}),
		...(capabilities.sendMedia ? { sendMedia: f.sender.sendMedia } : {}),
	};
	const useCase = createWecomDeliveryV1({
		store: f.store,
		authorization: f.authorization,
		sender,
		answerReferences,
	});
	f.store.claim.mockResolvedValueOnce(
		name.includes("execution")
			? {
					...mediaClaim("[a](sandbox:out/chart.png)", [png]),
					executionId: null,
				}
			: mediaClaim("[a](sandbox:out/chart.png)", [png]),
	);
	await useCase.dispatch();
	expect(f.sender.planMedia).not.toHaveBeenCalled();
	expect(f.sender.send).toHaveBeenCalledWith(
		expect.objectContaining({ text: "chart.png（当前渠道不支持发送文件）" }),
	);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
});

it.each([
	[
		"throws",
		() => {
			throw new Error("parser");
		},
	],
	[
		"returns an out-of-range span",
		() => [
			{ start: 0, end: 999, kind: "link", workspaceReference: "x", label: "" },
		],
	],
] as const)(
	"fails the reply when the reference parser %s (#3229)",
	async (_name, parse) => {
		const f = fixture();
		const useCase = createWecomDeliveryV1({
			store: f.store,
			authorization: f.authorization,
			sender: f.sender,
			answerReferences: parse as WecomAnswerReferenceParserV1,
		});
		await useCase.dispatch();
		expect(f.sender.send).not.toHaveBeenCalled();
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "failed");
	},
);

it("still fails an answer the Store marked beyond the bound even with result files (#3229)", async () => {
	const f = mediaFixture();
	f.store.claim.mockResolvedValueOnce({
		...mediaClaim("", [png]),
		textDeltas: [],
		answerTooLong: true,
	});
	await f.useCase.dispatch();
	expect(f.sender.planMedia).not.toHaveBeenCalled();
	expect(f.sender.send).not.toHaveBeenCalled();
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "failed");
});

it("summarizes unreferenced files in one line when listing them would exceed the bound (#3229)", async () => {
	const f = mediaFixture();
	const answer = "x".repeat(20_480 - 100);
	const files = Array.from({ length: 3 }, (_, index) => ({
		...acpImage,
		fileId: `file-acp-${index}`,
		name: `image-${index}.gif`,
	}));
	f.store.claim.mockResolvedValueOnce(
		mediaClaim(answer, [
			...files,
			{ ...pdf, sizeBytes: 21 * mebibyte, workspaceReference: null },
		]),
	);
	await f.useCase.dispatch();
	const text = f.sender.send.mock.calls[0]?.[0].text ?? "";
	expect(text).toBe(`${answer}\n\n另有 3 个文件见下方，1 个文件未发送`);
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(20_480);
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(3);
});

it("AC-5: stops sending media when the channel revision changes between files (#3229)", async () => {
	const f = mediaFixture();
	f.sender.sendMedia.mockImplementationOnce(async () => {
		f.authorization.authorize.mockResolvedValue({
			outcome: "allowed",
			authority: { ...authority, channelRevision: "c2" },
		});
		return "sent";
	});
	f.store.claim.mockResolvedValueOnce(
		mediaClaim("[a](sandbox:out/chart.png) [b](sandbox:out/report.pdf)", [
			png,
			pdf,
		]),
	);
	await f.useCase.dispatch();
	expect(f.sender.sendMedia).toHaveBeenCalledTimes(1);
	expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "unknown");
});

// #3376：排队消息的最终结果与排队已满的繁忙提示（工程 Spec §12.5，企微部署固定文案）。
it.each([
	[
		"still waiting at the reply deadline",
		{
			executionStatus: "waiting",
			answerReady: false,
			textDeltas: [],
			queue: { failureCode: null },
		},
		wecomReplyTimeoutTextV1,
	],
	[
		"timed out in the queue",
		{
			executionStatus: "failed",
			answerReady: true,
			queue: { failureCode: "TASK_WAIT_TIMEOUT" },
		},
		wecomQueueTimeoutTextV1,
	],
	[
		"cancelled because the Agent stopped",
		{
			executionStatus: "failed",
			answerReady: true,
			queue: { failureCode: "AGENT_UNAVAILABLE" },
		},
		"已取消：Agent 当前不可用，本条消息未处理",
	],
	[
		"cancelled because the conversation became unavailable",
		{
			executionStatus: "failed",
			answerReady: true,
			queue: { failureCode: "CONVERSATION_UNAVAILABLE" },
		},
		"当前会话不可用，发送 /new 开始新会话",
	],
	[
		"cancelled because authorization was revoked",
		{
			executionStatus: "cancelled",
			answerReady: true,
			queue: { failureCode: "AUTHORIZATION_REVOKED" },
		},
		"已取消：权限已失效，本条消息未处理",
	],
	[
		"a started queued message that completed",
		{ executionStatus: "completed", queue: { failureCode: null } },
		"final reply",
	],
	[
		"a started queued message that ran past the reply deadline",
		{
			executionStatus: "processing",
			answerReady: false,
			queue: { failureCode: null },
		},
		// #3377：已开始处理的排队消息按普通回复超时定稿，保留已有回答。
		`final reply\n\n${wecomReplyTimeoutTextV1}`,
	],
	[
		"a busy receipt with a full queue",
		{ acceptanceStatus: "busy" as const, queuedCount: 3 },
		"当前会话已有 3 条消息在排队，请等前面的消息处理后再发送",
	],
	[
		"a busy receipt without queued messages",
		{ acceptanceStatus: "busy" as const, queuedCount: 0 },
		"Agent 正忙，请稍后重试",
	],
])(
	"replies to %s with the fixed queue text (#3376)",
	async (_name, changes: Partial<WecomDeliveryClaimV1>, expected) => {
		const { f, input } = await sentFor({
			...changes,
		});
		expect(input?.text).toBe(expected);
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
	},
);

// #3377：失败说明按已持久的受限原因归入工程 Spec §16.1.1 的分类，内部错误附追踪编号。
it.each([
	[
		{ modelFailureCode: "dependency_unavailable" },
		"本次任务执行失败，模型服务暂时繁忙或超时，请稍后重试",
	],
	[
		{ taskReason: "AGENT_UNAVAILABLE" },
		"本次任务执行失败，Agent 正在更新，请在更新完成后重试",
	],
	[
		{ dispatchCode: "RUNTIME_SESSION_PREPARATION_FAILED" },
		"本次任务执行失败，会话准备失败，请重试，仍失败时新建会话",
	],
	[
		{ dispatchCode: "RUNTIME_FILE_INPUT_UNAVAILABLE" },
		"本次任务执行失败，附件无法读取，请重新发送附件",
	],
	[
		{ dispatchCode: "AUTHORIZATION_REVOKED" },
		"本次任务执行失败，当前没有使用该 Agent 的权限，请联系 Agent Owner 或管理员",
	],
	[
		{ runtimeCode: "RELAY_KEY_UNAVAILABLE" },
		"本次任务执行失败，个人 Relay Key 不可用，请到个人设置处理",
	],
	[
		{ taskReason: "TASK_WAIT_TIMEOUT" },
		"排队超时，等待超过时限仍未开始，本条消息未处理，请稍后重新发送",
	],
	[
		{ dispatchCode: "RUNTIME_SESSION_BLOCKED" },
		"本次任务执行失败，当前会话不可用，发送 /new 开始新会话",
	],
	[
		{ dispatchCode: "RUNTIME_RECOVERY_TIMEOUT" },
		"本次任务执行失败，平台内部错误，反馈时请提供追踪编号 trace-9",
	],
	[{}, "本次任务执行失败，平台内部错误，反馈时请提供追踪编号 trace-9"],
] as const)(
	"explains failure %j with its §16.1.1 category text (#3377 AC-2)",
	async (failure, text) => {
		const { input } = await sentFor({
			executionStatus: "failed",
			textDeltas: ["不应出现的半成品"],
			failure,
			traceId: "trace-9",
		});
		expect(input).toEqual({
			scope: claim.scope,
			replyHandle: claim.replyHandle,
			text,
			revalidate: expect.any(Function),
		});
	},
);

it.each([
	[
		{ status: "accepted", failureCode: null },
		"已补充到当前回复，答案见原消息的回复",
	],
	[
		{ status: "failed", failureCode: "QUEUE_FULL" },
		"投递失败：排队已满，请重新发送",
	],
	[
		{ status: "failed", failureCode: "AUTHORIZATION_REVOKED" },
		"投递失败：权限已失效，请重新发送",
	],
	[
		{ status: "failed", failureCode: "ORIGINAL_RESPONSE_NOT_STARTED" },
		"投递失败：原回复未开始，请重新发送",
	],
	[{ status: "failed", failureCode: null }, "投递失败，请重新发送"],
	[{ status: "pending", failureCode: null }, wecomReplyTimeoutTextV1],
] as const)(
	"ends a supplementary instruction with its own result instead of the original answer (#3437): %o",
	async (supplement, text) => {
		// 原 Execution 已完成且有答案，也不能在补充指令的 stream 上重复发送答案、思考或文件。
		const { f, input } = await sentFor({
			supplement,
			merged: true,
			answerReady: false,
		});
		expect(input).toEqual({
			scope: claim.scope,
			replyHandle: claim.replyHandle,
			text,
			revalidate: expect.any(Function),
		});
		expect(f.store.prepare).toHaveBeenCalledWith(
			expect.any(Object),
			expect.any(Object),
			[],
		);
		expect(f.store.finish).toHaveBeenCalledWith(expect.any(Object), "sent");
	},
);

it("uses the fixed supplementary instruction texts (#3437)", () => {
	expect(wecomSupplementAcceptedTextV1).toBe(
		"已补充到当前回复，答案见原消息的回复",
	);
	expect(wecomSupplementFailedTextV1(null)).toBe("投递失败，请重新发送");
});
