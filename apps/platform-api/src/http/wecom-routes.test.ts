import { pilotBrowserHttpOpenApiPathsV1 } from "@agent-infra/contracts/pilot";
import {
	createWecomAdapterV1,
	type WecomConfigurationV1,
} from "@agent-infra/wecom";
import { wecomCallbackFixtureV1 } from "@agent-infra/wecom/testing";
import { expect, it } from "vitest";
import { createPlatformHealthApp } from "../app.ts";
import {
	registerWecomReceiptRoutesV1,
	registerWecomRoutesV1,
} from "./wecom-routes.ts";

const config: WecomConfigurationV1 = {
	agentId: "agent",
	bindingReference: "binding",
	kind: "wecom_bot",
	botId: "bot",
	token: "fixture",
	encodingAesKey: Buffer.alloc(32, 7).toString("base64").slice(0, 43),
	credentialVersion: "v1",
};
const message = {
	msgid: "event",
	aibotid: "bot",
	chattype: "group",
	chatid: "group",
	from: { userid: "sender" },
	msgtype: "text",
	text: { content: "private fixture content" },
	response_url:
		"https://qyapi.weixin.qq.com/cgi-bin/aibot/response?response_code=fixture",
};
function fixture(
	outcome:
		| "accepted"
		| "denied"
		| "missing-personal-key"
		| "queued"
		| "interrupt",
	protectReply: () => Promise<string> = async () => "protected",
	acceptMessages?: () => Promise<boolean>,
) {
	const app = createPlatformHealthApp();
	const replies: string[] = [];
	const finishes: boolean[] = [];
	const seen: unknown[] = [];
	const observed: string[] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const fences: unknown[] = [];
	const now = new Date();
	registerWecomRoutesV1(app, {
		resolveBinding: async () => config,
		...(acceptMessages ? { acceptMessages } : {}),
		adapter: {
			...createWecomAdapterV1({ now: () => now, protectReply }),
			passiveReply(...args) {
				replies.push(args[3]);
				finishes.push(args[4] ?? true);
				return createWecomAdapterV1({
					now: () => now,
					protectReply,
				}).passiveReply(...args);
			},
		},
		channel: {
			async receive(input, fence, signal) {
				seen.push(input);
				signals.push(signal);
				fences.push(fence);
				return outcome === "missing-personal-key"
					? {
							outcome: "unavailable" as const,
							reason: "personal_relay_key_unavailable" as const,
						}
					: outcome === "denied"
						? { outcome }
						: {
								outcome: "accepted" as const,
								receipt: {
									receiptId: "receipt",
									status: "accepted",
									conversationId: "conversation",
									executionId: "execution",
									...(outcome === "queued" || outcome === "interrupt"
										? { queuePosition: 1 }
										: {}),
									...(outcome === "interrupt"
										? { interrupt: true as const }
										: {}),
								},
							};
			},
		},
		receipts: {
			async read() {
				return null;
			},
			async list() {
				return { items: [], nextCursor: null };
			},
			async abandon() {
				return false;
			},
		},
		observe: (result) => observed.push(result),
	});
	return {
		app,
		replies,
		finishes,
		seen,
		observed,
		signals,
		fences,
		request: () => wecomCallbackFixtureV1(config, message, now),
	};
}
it("returns 503 when durable reply protection is unavailable", async () => {
	const f = fixture("accepted", async () => {
		throw new Error("reply store unavailable");
	});
	const response = await f.app.request(f.request());
	expect(response.status).toBe(503);
	expect(f.seen).toHaveLength(0);
	expect(f.observed).toEqual(["unavailable"]);
});
it.each(["queued", "interrupt"] as const)(
	"replies to a %s callback with a control frame and preserves final",
	async (outcome) => {
		const f = fixture(outcome);
		const response = await f.app.request(f.request());
		expect(response.status).toBe(200);
		expect(f.finishes).toEqual([false]);
		expect(f.replies).toEqual([
			outcome === "interrupt"
				? "已收到，正在停止上一轮；确认结束后处理本条消息；后续状态可到平台查看"
				: "已排队：第 1 位，前面还有 0 条消息，当前回复结束后按顺序处理；后续状态可到平台查看",
		]);
	},
);
it("keeps verified messages out of Core when binding state is unavailable", async () => {
	const f = fixture(
		"accepted",
		async () => "protected",
		async () => {
			throw new Error("setup store unavailable");
		},
	);
	const response = await f.app.request(f.request());
	expect(response.status).toBe(503);
	expect(f.seen).toHaveLength(0);
	expect(f.observed).toEqual(["unavailable"]);
});
it("only hands a verified callback to Core and acknowledges saved acceptance", async () => {
	const f = fixture("accepted");
	const response = await f.app.request(f.request());
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("");
	expect(f.seen).toHaveLength(1);
	expect(f.observed).toEqual(["accepted"]);
	expect(JSON.stringify(f.observed)).not.toContain("private fixture");
});
it("returns an encrypted permission denial and rejects unsigned requests without invoking Core", async () => {
	const f = fixture("denied");
	const response = await f.app.request(f.request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		encrypt: expect.any(String),
		msgsignature: expect.any(String),
	});
	const invalid = await f.app.request("/callbacks/wecom/binding", {
		method: "POST",
		body: "{}",
	});
	expect(invalid.status).toBe(400);
	expect(f.seen).toHaveLength(1);
	expect(f.observed).toEqual(["denied", "invalid"]);
});

it("forwards the original callback signal to Core without a connection fence", async () => {
	const f = fixture("accepted");
	const controller = new AbortController();
	const request = new Request(f.request(), { signal: controller.signal });
	expect((await f.app.request(request)).status).toBe(200);
	expect(f.signals).toEqual([request.signal]);
	expect(f.fences).toEqual([undefined]);
	controller.abort();
	expect(f.signals[0]?.aborted).toBe(true);
});

it("4281 callback uses the existing Key hint with the encrypted passive reply", async () => {
	const f = fixture("missing-personal-key");
	const response = await f.app.request(f.request());
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		encrypt: expect.any(String),
		msgsignature: expect.any(String),
	});
	expect(f.replies).toEqual(["个人 Relay Key 不可用，请到个人设置处理"]);
	expect(f.observed).toEqual(["unavailable"]);
});

it("serializes current and historical receipts against both browser HTTP contracts", async () => {
	const base = "/api/v1/wecom/receipts";
	const historical = {
		receiptId: "old",
		status: "accepted",
		conversationId: "conversation",
		executionId: "old-execution",
		deliveryStatus: "sent",
	} as const;
	const items = [
		historical,
		...(
			[
				["interrupt", "query"],
				["steer", "set"],
				["queue", "invalid"],
			] as const
		).map(([busyMode, busyCommand]) => ({
			...historical,
			receiptId: busyCommand,
			status: "busy_mode" as const,
			conversationId: null,
			executionId: null,
			busyMode,
			busyCommand,
		})),
	];
	const app = createPlatformHealthApp();
	registerWecomReceiptRoutesV1(app, {
		identity: {
			resolve: async () => ({
				schemaVersion: 1,
				userId: "sender",
				displayName: "Fixture",
				accountStatus: "active",
				organizationIds: [],
				roles: ["employee"],
				authorizationRevision: "fixture",
			}),
			hydrateUsers: async () => [],
		},
		receipts: {
			list: async () => ({ items, nextCursor: null }),
			read: async (id) => items.find((item) => item.receiptId === id) ?? null,
			abandon: async () => false,
		},
	});
	const listSchema =
		pilotBrowserHttpOpenApiPathsV1[base].get.responses["200"].content[
			"application/json"
		].schema;
	const detailSchema =
		pilotBrowserHttpOpenApiPathsV1["/api/v1/wecom/receipts/{receiptId}"].get
			.responses["200"].content["application/json"].schema;
	const list = await app.request(base);
	expect(list.status).toBe(200);
	expect(listSchema.parse(await list.json())).toEqual({
		items,
		nextCursor: null,
	});
	for (const item of items) {
		const detail = await app.request(`${base}/${item.receiptId}`);
		expect(detail.status).toBe(200);
		expect(detailSchema.parse(await detail.json())).toEqual({
			schemaVersion: 1,
			...item,
		});
	}
	for (const invalid of [
		{ ...historical, busyMode: "queue" },
		{ ...historical, status: "busy_mode", busyCommand: "set" },
		{ ...historical, status: "busy_mode", busyMode: "queue" },
		{
			...historical,
			status: "busy_mode",
			busyMode: "queue",
			busyCommand: "other",
		},
	]) {
		expect(
			listSchema.safeParse({ items: [invalid], nextCursor: null }).success,
		).toBe(false);
		expect(
			detailSchema.safeParse({ schemaVersion: 1, ...invalid }).success,
		).toBe(false);
	}
});
