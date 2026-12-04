import { describe, expect, it, vi } from "vitest";
import type {
	WecomAuthorityV1,
	WecomAuthorizationPortV1,
	WecomSendPortV1,
} from "./wecom-channel.ts";
import {
	composeWecomProgressTextV1,
	createWecomProgressV1,
	type WecomProgressCandidateV1,
	type WecomProgressSnapshotV1,
	type WecomProgressStorePortV1,
} from "./wecom-progress.ts";
import type { WecomAnswerReferenceParserV1 } from "./wecom-reply-media.ts";

/** 只识别 `[说明](sandbox:路径)` 的引用解析替身。 */
const answerReferences: WecomAnswerReferenceParserV1 = (markdown) =>
	[...markdown.matchAll(/\[([^\]]*)\]\(sandbox:([^)\s]*)\)/gu)].map(
		(match) => ({
			start: match.index,
			end: match.index + match[0].length,
			kind: "link" as const,
			workspaceReference: match[2] ?? null,
			label: match[1] ?? "",
		}),
	);

const boundary = {
	schemaVersion: 1 as const,
	principal: { kind: "user" as const, id: "actor" },
	agentId: "agent",
	channelId: "wecom_bot:channel",
	identityRevision: "i1",
	agentAuthorizationRevision: "a1",
	accessSources: [{ kind: "user" as const, userId: "actor" }],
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
const candidate: WecomProgressCandidateV1 = {
	receiptId: "receipt",
	executionId: "execution",
	scope: {
		agentId: "agent",
		bindingReference: "binding",
		kind: "wecom_bot",
		senderId: "provider-user",
		peerId: "provider-user",
		conversationType: "single",
		threadId: null,
	},
	actorId: "actor",
	channelRevision: "c1",
	taskBoundary: boundary,
	replyHandle: "encrypted",
	streamFrameSeq: 1,
	nativeWaitingReserved: true,
	revision: "processing:3",
};
const snapshot: WecomProgressSnapshotV1 = {
	textDeltas: ["正在", "回答"],
	answerComplete: true,
};

function fixture() {
	const store = {
		progressCandidates: vi.fn<WecomProgressStorePortV1["progressCandidates"]>(
			async () => [candidate],
		),
		progressSnapshot: vi.fn<WecomProgressStorePortV1["progressSnapshot"]>(
			async () => snapshot,
		),
		reserveStreamFrame: vi.fn<WecomProgressStorePortV1["reserveStreamFrame"]>(
			async () => 1,
		),
	};
	const authorization = {
		authorize: vi.fn<WecomAuthorizationPortV1["authorize"]>(async () => ({
			outcome: "allowed",
			authority,
		})),
	};
	const update = vi.fn<NonNullable<WecomSendPortV1["update"]>>(
		async () => "queued",
	);
	const progress = createWecomProgressV1({
		store,
		authorization,
		sender: { update },
		answerReferences,
	});
	return {
		store,
		authorization,
		update,
		progress,
	};
}

describe("normal WeCom stream", () => {
	it.each([
		[["<Th", "ink>隔离样本</th", "ink>答案🙂"], "答案🙂"],
		[
			["甲\n  <思考>隐藏</思考>乙\n", "<mm:think>隐藏</mm:think>丙"],
			"甲\n  乙\n丙",
		],
		[
			["前文<Th", "InK>隔离样本</think>正文🙂<thought>隐藏</THOUGHT>尾段"],
			"前文正文🙂尾段",
		],
		[
			["前文<think>隔离样本</think>正文\n<reasoning>未闭合", "仍应隐藏"],
			"前文正文\n",
		],
		[["甲\n<thought>未闭合", "继续隐藏"], "甲\n"],
		[["请使用 <think> 标签"], "请使用 "],
		[["</thinking> \n答案"], "答案"],
		[["前缀", "</THINK>正文"], "前缀正文"],
		[["<THINKING>只有隐藏文本"], ""],
	])("projects the visible WeCom preview for %j", (textDeltas, expected) => {
		expect(
			composeWecomProgressTextV1({
				snapshot: { textDeltas, answerComplete: true },
				answerReferences,
			}),
		).toBe(expected);
	});

	it.each<[body: string, visibleBody: string]>([
		['<THINK source="a>b">隐藏<reaſoning/>仍隐藏</thinK >', ""],
		["<think>隐藏<THINK source='a>b'>内层</think >仍隐藏</think>", ""],
		[
			'<think>隐藏<thought source="a>b\n<think>">内层</think>仍隐藏</thought >',
			"",
		],
		["<think>隐藏<THINK source='a>b'>内层</think >仍隐藏", ""],
		['<think>隐藏</think mode="sample">仍隐藏</think>正文', "正文"],
		["<think>隐藏</think/>仍隐藏</think>正文", "正文"],
		['<thought note="残缺引号 <think>隐藏</think>正文', ""],
		['<think note="a>\n<thought>">隐藏</think>正文', "正文"],
		['<think>开头</think note="</think>隐藏">继续隐藏</think>正文', "正文"],
		['<think>开头</think note="</think>"继续隐藏</think>正文', "正文"],
		[
			'</think note="<think>字面</think>"> 后文',
			'</think note="<think>字面</think>"> 后文',
		],
		[
			"<thought isn't a tag <think>隐藏</think> user's 正常后文",
			"<thought isn't a tag  user's 正常后文",
		],
		["<think>隐藏</thought isn't a tag </think> user's 后文", " user's 后文"],
		['</think note="样本"普通后文', '</think note="样本"普通后文'],
		[
			"<think>隐藏</thought data-note = '示例</think>’'>仍隐藏</think>正文",
			"正文",
		],
		...[
			"a·b",
			"a‿b",
			"a⁀b",
			"a\u0300",
			"\u200C",
			"a\u{10000}",
			"\u{EFFFF}",
		].map<[string, string]>((attribute) => [
			`<think ${attribute}="sample">隐藏</think>正文`,
			"正文",
		]),
		['<think data-note="first" a\u{EFFFF}="sample">隐藏</think>正文', "正文"],
		['<thought source="a>b"/>正常后文', "正常后文"],
		['<threshold source="a>b">普通标记', '<threshold source="a>b">普通标记'],
	])("preserves visibility for every split of %s", (body, visibleBody) => {
		const prefix = "İstanbul🙂前文";
		const text = prefix + body;
		const expected = prefix + visibleBody;
		for (let offset = 1; offset < text.length; offset++) {
			const textDeltas = [text.slice(0, offset), text.slice(offset)];
			const prefixPreview = composeWecomProgressTextV1({
				snapshot: { textDeltas: textDeltas.slice(0, 1), answerComplete: true },
				answerReferences,
			});
			expect(expected.startsWith(prefixPreview)).toBe(true);
			expect(
				composeWecomProgressTextV1({
					snapshot: { textDeltas, answerComplete: true },
					answerReferences,
				}),
			).toBe(expected);
		}
	});

	it("hides split reasoning tags after indentation from an earlier delta", () => {
		expect(
			composeWecomProgressTextV1({
				snapshot: {
					textDeltas: ["前文\n  <思", "考>隐藏", "</思考>正文"],
					answerComplete: true,
				},
				answerReferences,
			}),
		).toBe("前文\n  正文");
	});

	it.each([
		{
			name: "closed inline think blocks",
			deltas: ["前文", "<ThInK>隔离样本</think>", "正文🙂"],
			updates: ["前文", null, "前文正文🙂"],
		},
		{
			name: "a split opening tag after Unicode text",
			deltas: ["İstanbul<Th", "InK>隔离样本</think>正文"],
			updates: ["İstanbul", "İstanbul正文"],
		},
		{
			name: "a split orphan closing tag before an inline block",
			deltas: ["前文</th", "ink> <think>隔离样本</think>后文"],
			updates: ["前文", "前文后文"],
		},
		{
			name: "an orphan closing tag before a partial opening tag",
			deltas: ["前文</think> <Th", "InK>隔离样本</think>正文"],
			updates: ["前文", "前文正文"],
		},
		{
			name: "an inline opening tag that closes in a later delta",
			deltas: ["前文<think>隔离样本", "</think>正文"],
			updates: ["前文", "前文正文"],
		},
		{
			name: "alternating inline blocks with split closing tags",
			deltas: [
				"前文<THINK>样本甲",
				"继续隐藏</th",
				"ink>正文<思考>样本乙",
				"</思",
				"考>尾段🙂",
			],
			updates: ["前文", null, "前文正文", null, "前文正文尾段🙂"],
		},
		{
			name: "same-name nested reasoning tags",
			deltas: [
				"前文<think>外层样本甲<think>内层样本乙",
				"</think>外层样本丙",
				"</think>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "different-name nested reasoning tags",
			deltas: [
				"前文<think>外层样本甲<thought>内层样本乙",
				"</thought>外层样本丙",
				"</think>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "crossed reasoning tags",
			deltas: [
				"前文<think>外层样本甲<thought>内层样本乙",
				"</think>相交样本丙",
				"</thought>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "Unicode-equivalent reasoning tag names",
			deltas: ["前文<reaſoning>合成样本", "</reasoning>后文"],
			updates: ["前文", "前文后文"],
		},
		{
			name: "a split Unicode-equivalent reasoning tag name",
			deltas: ["前文<reaſ", "oning>合成样本", "</reasoning>后文"],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "an attributed opening crossed with a bare opening",
			deltas: [
				'前文<think>外层\n<thought type="sample">内层',
				"</think>隐藏尾段",
				"</thought>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "a closing tag with whitespace crossed with a bare closing tag",
			deltas: [
				"前文<think>外层\n<thought>内层",
				"</think>隐藏尾段",
				"</thought >后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "an attributed closing lookalike",
			deltas: [
				"前文<think>思考开头",
				'</think mode="sample">隐藏尾段',
				"</think>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "an attributed closing lookalike containing a quoted close",
			deltas: [
				"前文<think>思考开头",
				'</think note="</think>隐藏',
				'">隐藏尾段',
				"</think>后文",
			],
			updates: ["前文", null, null, "前文后文"],
		},
		{
			name: "plain text after an unquoted closing lookalike",
			deltas: ["前文 </think note=示例", "，接下来是第二段清楚的正文。"],
			updates: [
				"前文 </think note=示例",
				"前文 </think note=示例，接下来是第二段清楚的正文。",
			],
		},
		{
			name: "plain text after a quoted closing lookalike",
			deltas: ['前文 </think note="样本"', "普通后文，明天温度继续上升。"],
			updates: [
				'前文 </think note="样本"',
				'前文 </think note="样本"普通后文，明天温度继续上升。',
			],
		},
		{
			name: "English apostrophes around a complete reasoning block",
			deltas: [
				"前文 <thought isn't a tag ",
				"<think>隐藏样本</think>",
				" user's 正常后文",
			],
			updates: [
				"前文 <thought isn't a tag ",
				null,
				"前文 <thought isn't a tag  user's 正常后文",
			],
		},
		{
			name: "English apostrophes around an authentic reasoning close",
			deltas: [
				"前文<think>隐藏开头",
				"</thought isn't a tag ",
				"</think>",
				" user's 正常后文",
			],
			updates: ["前文", null, null, "前文 user's 正常后文"],
		},
		{
			name: "visible text before an unresolved angle in a closing lookalike",
			deltas: ['前文 </think note="字面', "<th", 'ink>示例</think>"> 后文'],
			updates: [
				'前文 </think note="字面',
				null,
				'前文 </think note="字面<think>示例</think>"> 后文',
			],
		},
		...["a·b", "a‿b"].flatMap((attribute) => [
			{
				name: `an opening with XML attribute ${attribute}`,
				deltas: [`前文<think ${attribute}="sample">思考样本`, "</think>后文"],
				updates: ["前文", "前文后文"],
			},
			{
				name: `a closing lookalike quoting a close in attribute ${attribute}`,
				deltas: [
					"前文<think>隐藏",
					`</thought ${attribute}="示例</think>">隐藏尾段`,
					"</think>后文",
				],
				updates: ["前文", null, "前文后文"],
			},
		]),
		{
			name: "a supplementary attribute initial split between UTF-16 code units",
			deltas: ["前文<think \uD801", '\uDC00="sample">隐藏', "</think>后文"],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "a supplementary attribute continuation split between UTF-16 code units",
			deltas: ["前文<think attr\uD801", '\uDC00="sample">隐藏', "</think>后文"],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "XML name characters that can also separate attributes",
			deltas: [
				'前文<think a\u16801="sample" \u1680',
				'="second" data=\uFEFF"third">隐藏',
				"</think>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "an actual assignment after a name and whitespace",
			deltas: [
				"前文<think>隐藏",
				'</thought \u1680="示例</think>">隐藏尾段',
				"</think>后文",
			],
			updates: ["前文", null, "前文后文"],
		},
		...[16, 64, 256].map((count) => ({
			name: `a tag with ${count} assigned attributes`,
			deltas: [
				"前文<think",
				Array.from(
					{ length: count },
					(_, index) => ` note-${index}="示例"`,
				).join(""),
				">隐藏</think>后文",
			],
			updates: ["前文", null, "前文后文"],
		})),
		{
			name: "a self-closing closing lookalike",
			deltas: ["前文<think>思考开头", "</think/>隐藏尾段", "</think>后文"],
			updates: ["前文", null, "前文后文"],
		},
		{
			name: "a dangling attribute quote followed by a complete reasoning block",
			deltas: ['前文 <thought note="字面说明 ', "<think>隐藏样本</think>后文"],
			updates: ["前文 ", null],
		},
		{
			name: "an unfinished line-start attribute with a later closing tag",
			deltas: ['前文\n<think note="x>隐藏', "</think>后文"],
			updates: ["前文\n", null],
		},
		{
			name: "a quoted line that looks like a reasoning tag",
			deltas: [
				'前文示例 <think note="a>\n<thought>">',
				"普通后文</thought>后文",
			],
			updates: ["前文示例 ", null],
		},
		{
			name: "a bare literal opening tag stays ambiguous until completion",
			deltas: ["请使用 <think> 标签", "说明规则"],
			updates: ["请使用 ", null],
		},
		{
			name: "a tag prefix that resolves to ordinary text",
			deltas: ["请使用 <th", "reshold> 参数"],
			updates: ["请使用 ", "请使用 <threshold> 参数"],
		},
		{
			name: "the approved split-indentation exception",
			deltas: ["前文\n  ", "<Th", "ink>隔离样本", "</think>正文"],
			updates: ["前文\n  ", null, null, "前文\n  正文"],
		},
	])("sends only new visible text for $name", async ({ deltas, updates }) => {
		const f = fixture();
		for (const [index, expected] of updates.entries()) {
			f.store.progressCandidates.mockResolvedValue([
				{ ...candidate, revision: `processing:${index}` },
			]);
			f.store.progressSnapshot.mockResolvedValue({
				textDeltas: deltas.slice(0, index + 1),
				answerComplete: true,
			});
			const previous = f.update.mock.calls.length;
			expect(await f.progress.tick()).toBe(expected === null ? 0 : 1);
			if (expected === null) {
				expect(f.update).toHaveBeenCalledTimes(previous);
			} else {
				const [frame] = f.update.mock.calls[previous] ?? [];
				expect(frame?.text).toBe(expected);
				expect(await frame?.prepare()).toBe(true);
			}
		}
	});

	it("rewrites staged file references and preserves the UTF-8 final marker budget", () => {
		expect(
			composeWecomProgressTextV1({
				snapshot: {
					textDeltas: ["见 [报告](sandbox:out/report.pdf)"],
					answerComplete: true,
				},
				answerReferences,
			}),
		).toBe("见 report.pdf（未发布）");
		const text = composeWecomProgressTextV1({
			snapshot: {
				textDeltas: [`🙂${"中".repeat(6_824)}🙂xxxx`],
				answerComplete: true,
			},
			answerReferences,
		});
		expect(text).toMatch(/^🙂中+（回答较长，已截断）$/u);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(20_477);
		expect(text.isWellFormed()).toBe(true);
	});

	it("opens with an empty think seed and only updates when the visible answer changes", async () => {
		const f = fixture();
		f.store.progressCandidates.mockResolvedValueOnce([
			{ ...candidate, streamFrameSeq: 0, nativeWaitingReserved: false },
		]);
		expect(await f.progress.tick()).toBe(1);
		expect(f.update.mock.calls[0]?.[0]?.text).toBe("<think></think>");
		expect(await f.update.mock.calls[0]?.[0]?.prepare()).toBe(true);

		f.store.progressSnapshot.mockResolvedValueOnce({
			textDeltas: ["<Th", "ink>私有思考"],
			answerComplete: true,
		});
		expect(await f.progress.tick()).toBe(0);
		expect(await f.progress.tick()).toBe(0);
		expect(f.store.progressSnapshot).toHaveBeenCalledTimes(1);

		f.store.progressCandidates.mockResolvedValue([
			{ ...candidate, revision: "4" },
		]);
		f.store.progressSnapshot.mockResolvedValueOnce({
			textDeltas: ["<Th", "ink>私有思考</think>正在", "回答"],
			answerComplete: true,
		});
		expect(await f.progress.tick()).toBe(1);
		expect(f.update.mock.calls[1]?.[0]?.text).toBe("正在回答");
		expect(await f.update.mock.calls[1]?.[0]?.prepare()).toBe(true);
		expect(await f.progress.tick()).toBe(0);
	});

	it("opens native waiting after a queued reply's control frames", async () => {
		const f = fixture();
		f.store.progressCandidates.mockResolvedValue([
			{ ...candidate, streamFrameSeq: 2, nativeWaitingReserved: false },
		]);
		expect(await f.progress.tick()).toBe(1);
		expect(f.update.mock.calls[0]?.[0]?.text).toBe("<think></think>");
	});
	it("revalidates and persists the frame sequence right before each frame", async () => {
		const f = fixture();
		await f.progress.tick();
		const prepare = f.update.mock.calls[0]?.[0]?.prepare;
		expect(await prepare?.()).toBe(true);
		expect(f.authorization.authorize).toHaveBeenCalledWith(
			candidate.scope,
			"use",
			boundary,
		);
		expect(f.store.reserveStreamFrame).toHaveBeenCalledWith(candidate);
		// 回执已进入终态回复或持有者已切换：不发送该帧。
		f.store.reserveStreamFrame.mockResolvedValueOnce(null);
		expect(await prepare?.()).toBe(false);
		f.store.reserveStreamFrame.mockRejectedValueOnce(new Error("db"));
		expect(await prepare?.()).toBe(false);
	});

	it("passes the pinned Connection provider to revalidation", async () => {
		const fact = {
			schemaVersion: 1 as const,
			providerId: "provider-1",
			bindingReference: "binding",
			senderId: "actor",
			authorizationReference: "ref",
			authorizationRevision: "r1",
			grantRevision: "g1",
			revocationRevision: "v1",
			expiresAt: "2099-01-01T00:00:00.000Z",
		};
		const f = fixture();
		f.store.progressCandidates.mockResolvedValue([
			{ ...candidate, connectionAuthorizationFact: fact },
		]);
		f.authorization.authorize.mockResolvedValue({
			outcome: "allowed",
			authority: { ...authority, connectionAuthorizationFact: fact },
		});
		await f.progress.tick();
		expect(await f.update.mock.calls[0]?.[0]?.prepare()).toBe(true);
		expect(f.authorization.authorize).toHaveBeenCalledWith(
			candidate.scope,
			"use",
			boundary,
			"provider-1",
		);
	});

	it("stops updating a stream once revalidation confirms revocation (#3377)", async () => {
		const f = fixture();
		await f.progress.tick();
		f.authorization.authorize.mockResolvedValueOnce({
			outcome: "allowed",
			authority: {
				...authority,
				actor: { ...authority.actor, actorId: "someone-else" },
			},
		});
		expect(await f.update.mock.calls[0]?.[0]?.prepare()).toBe(false);
		expect(f.store.reserveStreamFrame).not.toHaveBeenCalled();
		expect(await f.progress.tick()).toBe(0);
		expect(f.update).toHaveBeenCalledTimes(1);
	});

	it("reserves a new waiting frame after a confirmed rejection advanced the receipt sequence", async () => {
		const f = fixture();
		f.store.progressCandidates.mockResolvedValueOnce([
			{ ...candidate, streamFrameSeq: 0, nativeWaitingReserved: false },
		]);
		expect(await f.progress.tick()).toBe(1);
		const opening = f.update.mock.calls[0]?.[0];
		expect(await opening?.prepare()).toBe(true);
		opening?.onWaitingUnaccepted?.();
		expect(await f.progress.tick()).toBe(1);
		const retry = f.update.mock.calls[1]?.[0];
		expect(retry?.text).toBe("<think></think>");
		expect(await retry?.prepare()).toBe(true);
		expect(f.store.reserveStreamFrame).toHaveBeenLastCalledWith(candidate);
		expect(await f.progress.tick()).toBe(1);
		expect(f.update.mock.calls[2]?.[0].text).toBe("正在回答");
	});

	it("retries unchanged cumulative text after a queued frame could not be prepared", async () => {
		const f = fixture();
		await f.progress.tick();
		f.authorization.authorize.mockResolvedValueOnce({ outcome: "unavailable" });
		expect(await f.update.mock.calls[0]?.[0]?.prepare()).toBe(false);
		expect(f.store.reserveStreamFrame).not.toHaveBeenCalled();
		expect(await f.progress.tick()).toBe(1);
		f.store.reserveStreamFrame.mockResolvedValueOnce(null);
		expect(await f.update.mock.calls[1]?.[0]?.prepare()).toBe(false);
		expect(await f.progress.tick()).toBe(1);
		expect(await f.update.mock.calls[2]?.[0]?.prepare()).toBe(true);
		expect(await f.progress.tick()).toBe(0);
	});

	it("retries a frame the sender could not queue on the next tick", async () => {
		const f = fixture();
		f.update.mockResolvedValueOnce("failed");
		expect(await f.progress.tick()).toBe(0);
		expect(await f.progress.tick()).toBe(1);
	});

	it("isolates per-stream failures and forgets finished receipts", async () => {
		const other = { ...candidate, receiptId: "other", replyHandle: "other" };
		const f = fixture();
		f.store.progressCandidates.mockResolvedValue([candidate, other]);
		f.store.progressSnapshot
			.mockRejectedValueOnce(new Error("read"))
			.mockResolvedValue(snapshot);
		expect(await f.progress.tick()).toBe(1);
		expect(f.update).toHaveBeenCalledWith(
			expect.objectContaining({ replyHandle: "other" }),
		);
		f.store.progressCandidates.mockResolvedValue([]);
		await f.progress.tick();
		f.store.progressCandidates.mockResolvedValue([other]);
		f.store.progressSnapshot.mockClear();
		await f.progress.tick();
		expect(f.store.progressSnapshot).toHaveBeenCalledTimes(1);
	});

	it("does nothing for reply methods that cannot update a sent reply", async () => {
		const store = {
			progressCandidates: vi.fn(async () => [candidate]),
			progressSnapshot: vi.fn(async () => snapshot),
			reserveStreamFrame: vi.fn(async () => 1),
		};
		const progress = createWecomProgressV1({
			store,
			authorization: { authorize: vi.fn() },
			sender: {},
			answerReferences,
		});
		expect(await progress.tick()).toBe(0);
		expect(store.progressCandidates).not.toHaveBeenCalled();
	});
});
