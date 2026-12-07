import { createHmac, timingSafeEqual } from "node:crypto";

const verifiedAdmissions = new WeakSet<object>();

/** A deployment proof carries the verified scope only. It never retains credentials. */
export type CodexContainerBoundaryAdmissionV1 = Readonly<{
	agentId: string;
	scope: string;
}>;

export function verifyCodexContainerBoundaryAdmissionV1(input: {
	agentId: string;
	scope: string;
	attestation: string;
	serviceToken: string;
}): CodexContainerBoundaryAdmissionV1 {
	const { agentId, scope, attestation, serviceToken } = input;
	const validScope =
		scope === agentId ||
		(scope.startsWith(`${agentId}:`) && scope.length > agentId.length + 1);
	if (
		!agentId ||
		!serviceToken ||
		!validScope ||
		!/^[\x21-\x7e]{1,256}$/.test(scope) ||
		!/^[A-Za-z0-9_-]{43}$/.test(attestation)
	)
		throw new Error("CODEX_CONTAINER_BOUNDARY_INVALID");
	const expected = createHmac("sha256", serviceToken)
		.update(`agent-infra-container-boundary-v1\0${scope}`)
		.digest("base64url");
	if (!timingSafeEqual(Buffer.from(expected), Buffer.from(attestation)))
		throw new Error("CODEX_CONTAINER_BOUNDARY_INVALID");
	const admission = Object.freeze({ agentId, scope });
	verifiedAdmissions.add(admission);
	return admission;
}

export function isCodexContainerBoundaryAdmissionV1(
	value: unknown,
): value is CodexContainerBoundaryAdmissionV1 {
	return !!value && typeof value === "object" && verifiedAdmissions.has(value);
}

export type CodexContainerBoundaryConversationV1 = Readonly<{
	agentId: string;
	conversationId: string;
	sessionGeneration: number;
}>;

export function matchesCodexContainerBoundaryConversationV1(
	admission: CodexContainerBoundaryAdmissionV1,
	binding: CodexContainerBoundaryConversationV1,
) {
	return (
		binding.agentId === admission.agentId &&
		typeof binding.conversationId === "string" &&
		binding.conversationId.length > 0 &&
		admission.scope === `${binding.agentId}:${binding.conversationId}` &&
		Number.isSafeInteger(binding.sessionGeneration) &&
		binding.sessionGeneration > 0
	);
}
