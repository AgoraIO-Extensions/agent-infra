import { expect, it, vi } from "vitest";
import { createSub2ApiManualRelayKeyConfirmationV1 } from "./index.js";

it.each([
	["active", 17, 1_150, "authorized"],
	["inactive", 17, 1_150, "denied"],
	["active", 24, 1_150, "unavailable"],
	["active", 17, 2_050, "unavailable"],
] as const)(
	"confirms a %s Sub2API account with owner %i and %i ms under the shared admission deadline",
	async (status, ownerId, accountMs, expected) => {
		vi.useFakeTimers();
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 2_000);
		const keyValue = "synthetic-manual-relay-key";
		const confirm = createSub2ApiManualRelayKeyConfirmationV1({
			origin: "https://relay.example.test",
			relayReadKey: "synthetic-metadata-read-capability",
			accounts: { "employee-fixture": 17 },
			agentGroupIds: [23],
			fetch: async (url) => {
				const isKeyPage = new URL(String(url)).pathname.endsWith("/api-keys");
				await new Promise((resolve) =>
					setTimeout(resolve, isKeyPage ? 950 : accountMs),
				);
				return Response.json({
					code: 0,
					data: isKeyPage
						? {
								items: [
									{
										user_id: ownerId,
										key: keyValue,
										status: "active",
										group_id: 23,
										group: { id: 23, status: "active" },
										quota: 0,
										quota_used: 0,
										expires_at: null,
									},
								],
								total: 1,
							}
						: { id: 17, status },
				});
			},
		});
		try {
			const outcome = confirm(
				{ subjectId: "employee-fixture", keyValue },
				controller.signal,
			);
			await vi.advanceTimersByTimeAsync(2_000);
			await expect(outcome).resolves.toBe(expected);
		} finally {
			vi.useRealTimers();
		}
	},
);

it.each([
	["account missing", "account", 404, 404, "USER_NOT_FOUND", "denied"],
	["unrelated 404", "account", 404, 404, "ROUTE_NOT_FOUND", "unavailable"],
	["wrong envelope", "account", 404, 0, "USER_NOT_FOUND", "unavailable"],
	["supplier failure", "account", 503, 503, "USER_NOT_FOUND", "unavailable"],
	["Key-list 404", "keys", 404, 404, "USER_NOT_FOUND", "unavailable"],
] as const)(
	"confirms the Sub2API manual payer when the supplier returns %s",
	async (_label, endpoint, status, code, reason, expected) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
			const isKeyPage = new URL(String(url)).pathname.endsWith("/api-keys");
			if (endpoint === "account" || isKeyPage)
				return Response.json({ code, reason }, { status });
			return Response.json({ code: 0, data: { id: 17, status: "active" } });
		});

		const confirm = createSub2ApiManualRelayKeyConfirmationV1({
			origin: "https://relay.example.test",
			relayReadKey: "synthetic-metadata-read-capability",
			accounts: { "employee-fixture": 17 },
			agentGroupIds: [23],
			fetch,
		});
		await expect(
			confirm(
				{
					subjectId: "employee-fixture",
					keyValue: "synthetic-manual-relay-key",
				},
				new AbortController().signal,
			),
		).resolves.toBe(expected);
		expect(fetch).toHaveBeenCalledTimes(2);
	},
);
