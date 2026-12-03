import type { ApiPrincipalV1 } from "./audit-query.ts";
import { platformIdempotencyV1 } from "./idempotency.ts";

export function agentApiCreationIdsV1(principal: ApiPrincipalV1, key: string) {
	const digest = platformIdempotencyV1.canonicalRequestDigest({
		operation: "agent.api.create.v1",
		principal: { ...principal },
		key,
	});
	return {
		agentId: `agent_api_${digest}`,
		applicationId: `application_api_${digest}`,
	};
}
