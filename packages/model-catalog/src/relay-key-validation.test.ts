import { expect, it, vi } from "vitest";
import { createSub2ApiManualRelayKeyConfirmationV1 } from "./index.js";

it.each([
	["account missing", "account", 404, 404, "USER_NOT_FOUND", "denied"],
	["unrelated 404", "account", 404, 404, "ROUTE_NOT_FOUND", "unavailable"],
	["wrong envelope", "account", 404, 0, "USER_NOT_FOUND", "unavailable"],
	["supplier failure", "account", 503, 503, "USER_NOT_FOUND", "unavailable"],
	["Key-list 404", "keys", 404, 404, "USER_NOT_FOUND", "unavailable"],
] as const)(
	"confirms the Sub2API manual payer when the supplier returns %s",
	async (_label, endpoint, status, code, reason, expected) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json({ code, reason }, { status }),
		);
		if (endpoint === "keys")
			fetch.mockImplementationOnce(async () =>
				Response.json({ code: 0, data: { id: 17, status: "active" } }),
			);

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
		expect(fetch).toHaveBeenCalledTimes(endpoint === "account" ? 1 : 2);
	},
);
