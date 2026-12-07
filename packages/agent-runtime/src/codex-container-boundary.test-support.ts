import { createHmac } from "node:crypto";

import { verifyCodexContainerBoundaryAdmissionV1 } from "./codex-container-boundary.js";

export function syntheticCodexContainerBoundary(
	agentId = "synthetic-agent",
	conversationId = "synthetic-conversation",
) {
	const scope = `${agentId}:${conversationId}`;
	const serviceToken = "synthetic-worker-transport-token";
	return verifyCodexContainerBoundaryAdmissionV1({
		agentId,
		scope,
		serviceToken,
		attestation: createHmac("sha256", serviceToken)
			.update(`agent-infra-container-boundary-v1\0${scope}`)
			.digest("base64url"),
	});
}
