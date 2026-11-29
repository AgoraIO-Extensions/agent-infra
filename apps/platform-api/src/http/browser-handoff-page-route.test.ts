import { expect, it, vi } from "vitest";
import { createPlatformHealthApp } from "../app.js";
import { registerBrowserHandoffPageRoute } from "./browser-handoff-page-route.js";

const identity = {
	schemaVersion: 1 as const,
	userId: "owner",
	displayName: "Owner",
	accountStatus: "active" as const,
	organizationIds: [],
	roles: ["employee" as const],
	authorizationRevision: "rev",
};
const authority = {
	schemaVersion: 1 as const,
	actorId: "owner",
	channelId: "web",
	agentId: "agent",
	authorizationRevision: "rev",
	supportsSupplementaryInstruction: false,
};
const record = {
	handoffId: "handoff",
	status: "active" as const,
	reason: "human_judgment" as const,
	requestedAt: "2026-11-28T12:00:00Z",
	expiresAt: "2026-11-28T12:05:00Z",
	operatorId: "owner",
};
const path =
	"/api/v1/conversations/conversation/executions/execution/browser/handoffs/handoff/page";
function setup() {
	const app = createPlatformHealthApp();
	const authorize = vi
		.fn()
		.mockResolvedValue({ outcome: "allowed", authority });
	const page = vi.fn().mockResolvedValue({ record });
	registerBrowserHandoffPageRoute(app, {
		identity: { resolve: async () => identity, hydrateUsers: async () => [] },
		authorization: { authorize },
		page,
	});
	const post = (command: unknown, url = path) =>
		app.request(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(command),
		});
	return { authorize, page, post };
}

it("uses the signed-in identity and original scope, and rechecks authorization before delivery", async () => {
	const { authorize, page, post } = setup();
	const response = await post({ kind: "view" });
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(page.mock.calls[0]?.[0]).toMatchObject({
		actorId: "owner",
		agentId: "agent",
		conversationId: "conversation",
		executionId: "execution",
		handoffId: "handoff",
		command: { kind: "view" },
	});
	expect(authorize).toHaveBeenCalledTimes(2);
	expect(await response.json()).toEqual({ record });
});

it("rejects owner overrides and plaintext before calling the Worker", async () => {
	const { page, post } = setup();
	for (const command of [
		{ kind: "view", actorId: "elsewhere" },
		{ kind: "input", frameId: crypto.randomUUID(), value: "synthetic-field" },
	]) {
		expect((await post(command)).status).toBe(400);
	}
	expect(page).not.toHaveBeenCalled();
});

it("returns an invisible resource when ownership or current authorization changes", async () => {
	const { authorize, page, post } = setup();
	page.mockResolvedValueOnce({ record: { ...record, operatorId: "other" } });
	expect((await post({ kind: "view" })).status).toBe(404);
	authorize
		.mockResolvedValueOnce({ outcome: "allowed", authority })
		.mockResolvedValueOnce({ outcome: "revoked" });
	expect((await post({ kind: "view" })).status).toBe(404);
	authorize.mockResolvedValueOnce({ outcome: "denied" });
	expect(
		(
			await post(
				{ kind: "view" },
				path.replace("conversations/conversation/", "conversations/other/"),
			)
		).status,
	).toBe(404);
	expect(page).toHaveBeenCalledTimes(2);
});
