import { createHash } from "node:crypto";

/** Allocate the same IDs before storage, at preview, and across application retries. */
export function webApplicationIds(userId: string, idempotencyKey: string) {
	const digest = createHash("sha256")
		.update(
			JSON.stringify(["platform-web-application.v2", userId, idempotencyKey]),
		)
		.digest("hex");
	return { applicationId: `application_${digest}`, agentId: `agent_${digest}` };
}
