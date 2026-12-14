import { randomUUID } from "node:crypto";
import {
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
	parsePreviewCandidateAdoptionReceiptV1,
	previewCandidateDecisionPath,
} from "@agent-infra/model-catalog";
import type { PostgresConversationExecutionOptionsV1 } from "@agent-infra/platform-store";

export function createApiPreviewCandidateAdmissionV1(options: {
	readonly binding: ClaudePaseoCandidateBindingV1;
	readonly bindingSha256: string;
	readonly instance: string;
	readonly origin: string;
	readonly credential: string;
	readonly fetch?: typeof fetch;
}): NonNullable<PostgresConversationExecutionOptionsV1["candidateAdmission"]> {
	const url = new URL(previewCandidateDecisionPath, options.origin);
	const identity = claudePaseoScopeIdentityV1(options.binding);
	const process = randomUUID();
	return async ({ agentId, actorId, principalKind, operation }) => {
		const { binding } = options;
		const target = binding.target;
		if (target.agentId !== agentId) return undefined;
		if (
			(principalKind && principalKind !== "user") ||
			!binding.scope.userIds.includes(actorId)
		)
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		const wire = {
			process,
			instance: options.instance,
			decision: randomUUID(),
			operation,
		};
		const call = (action: "acquire" | "release") =>
			(options.fetch ?? fetch)(url, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
				headers: {
					authorization: `Bearer ${options.credential}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ ...wire, action }),
			});
		const response = await call("acquire");
		if (!response.ok) throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		const received: unknown = await response.json();
		const release = async () => {
			const reply = await call("release");
			if (reply.status !== 204)
				throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		};
		try {
			if (
				!received ||
				typeof received !== "object" ||
				Object.keys(received).length !== 2 ||
				!("decision" in received) ||
				received.decision !== wire.decision ||
				!("receipt" in received)
			)
				throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
			const receipt = parsePreviewCandidateAdoptionReceiptV1(received.receipt);
			if (
				receipt.agentId !== target.agentId ||
				receipt.slot !== target.slot ||
				receipt.namespace !== binding.scope.namespace ||
				receipt.namespaceUid !== target.namespaceUid ||
				receipt.installationId !== target.installationId ||
				receipt.clusterUid !== target.clusterUid ||
				receipt.bindingSha256 !== options.bindingSha256 ||
				receipt.source !== binding.scope.source ||
				receipt.configurationRevision !== target.configurationRevision ||
				receipt.imageDigest !== target.imageDigest ||
				receipt.scopeSha256 !== identity.sha256 ||
				receipt.validUntil !== identity.validUntil ||
				receipt.validUntil <= Date.now()
			)
				throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
			return {
				configurationRevision: receipt.configurationRevision,
				runtimeRevision: receipt.runtimeRevision,
				validUntil: receipt.validUntil,
				release,
			};
		} catch (error) {
			await release();
			throw error;
		}
	};
}
