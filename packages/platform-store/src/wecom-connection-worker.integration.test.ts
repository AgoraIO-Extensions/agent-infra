import type { WecomMessageV1 } from "@agent-infra/platform-core";
import postgres from "postgres";
import { expect, it } from "vitest";
import { createPlatformWecomConnectionsV1 } from "../../../apps/platform-worker/src/wecom-connections.ts";
import { migratePlatformDatabase } from "./migrate.ts";
import { startPostgresTestDatabase } from "./postgres-test.ts";

import { startWecomLoopback } from "./wecom-loopback.fixture.ts";

it("keeps one live owner, replies to denied ingress and fences old reply routes after takeover", async () => {
	const db = await startPostgresTestDatabase("wecom-owner-worker");
	const sql = postgres(db.databaseUrl);
	const provider = await startWecomLoopback();
	const received: WecomMessageV1[] = [];
	const states: string[] = [];
	const options = {
		...db,
		endpoint: provider.endpoint,
		bindings: async () => [
			{
				agentId: "agent",
				bindingReference: "binding",
				credentialVersion: "v1",
				botId: "bot",
				secret: "fixture",
			},
		],
		protectReply: async (route: unknown) => JSON.stringify(route),
		revealReply: async (handle: string) => JSON.parse(handle),
		observeConnection: (status: string) => states.push(status),
		receive: async (message: WecomMessageV1) => {
			received.push(message);
			return { outcome: "denied" as const };
		},
	};
	const first = createPlatformWecomConnectionsV1({
		...options,
		holderId: "one",
	});
	const second = createPlatformWecomConnectionsV1({
		...options,
		holderId: "two",
	});
	try {
		await migratePlatformDatabase(db);
		await sql`insert into platform.agents (id,current_configuration_revision,authorization_revision) values ('agent',1,'revision')`;
		await sql`insert into platform.agent_configuration_revisions (agent_id,revision,source_reference,created_at,configuration) values ('agent',1,'fixture',now(),${sql.json({ schemaVersion: 2, agentId: "agent", revision: 1, channels: [{ kind: "wecom_bot", bindingReference: "binding" }] })})`;
		await first.tick();
		await expect.poll(() => states).toContain("connected");
		await second.tick();
		expect(provider.connections.get("bot")).toHaveLength(1);
		provider.push("bot", "sender", "request", "event");
		await expect.poll(() => provider.replies.length).toBe(1);
		expect(received.map((message) => message.eventId)).toEqual(["event"]);
		expect(provider.replies[0]?.requestId).toBe("request");
		const message = received[0];
		if (!message) throw new Error("No message");
		expect(
			await second.sender.send({
				scope: message,
				replyHandle: message.replyHandle,
				text: "fixture",
			}),
		).toBe("failed");
		await sql`update platform.wecom_connections set lease_until=now()-interval '1 second'`;
		await second.tick();
		await expect.poll(() => provider.connections.get("bot")?.length).toBe(2);
		await first.tick();
		expect(
			await first.sender.send({
				scope: message,
				replyHandle: message.replyHandle,
				text: "fixture",
			}),
		).toBe("failed");
		expect(
			await second.sender.send({
				scope: message,
				replyHandle: message.replyHandle,
				text: "fixture",
			}),
		).toBe("failed");
		expect(provider.replies.length).toBe(1);
	} finally {
		await first.close();
		await second.close();
		await sql.end();
		await provider.close();
		await db.stop();
	}
}, 30000);
