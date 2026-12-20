import { randomUUID } from "node:crypto";
import {
	PreviewCandidateDecisionRequestV1Schema,
	PreviewCandidateDecisionResponseV1Schema,
	previewCandidateDecisionPath,
} from "@agent-infra/contracts/runtime";
import {
	type ClaudePaseoCandidateBindingV1,
	claudePaseoScopeIdentityV1,
	type PaseoStdioCandidateBindingV1,
	paseoStdioCandidateIdentityV1,
} from "@agent-infra/model-catalog";
import type { PostgresConversationExecutionOptionsV1 } from "@agent-infra/platform-store";

export function createApiPreviewCandidateAdmissionV1(options: {
	readonly binding:
		| ClaudePaseoCandidateBindingV1
		| PaseoStdioCandidateBindingV1;
	readonly bindingSha256: string;
	readonly instance: string;
	readonly origin: string;
	readonly credential: string;
	readonly fetch?: typeof fetch;
}): NonNullable<PostgresConversationExecutionOptionsV1["candidateAdmission"]> {
	const url = new URL(previewCandidateDecisionPath, options.origin);
	const binding = options.binding;
	const stdio = "driver" in binding ? binding : undefined;
	const stdioIdentity = stdio && paseoStdioCandidateIdentityV1(stdio);
	const identity =
		"driver" in binding
			? paseoStdioCandidateIdentityV1(binding)
			: claudePaseoScopeIdentityV1(binding);
	const process = randomUUID();
	return async ({ agentId, actorId, principalKind, operation, session }) => {
		const target = binding.target;
		if (
			target.agentId !== agentId ||
			(stdio && session && !session.paseoStdioCandidate)
		)
			return undefined;
		if (
			session?.paseoStdioCandidate &&
			(session.paseoStdioCandidate.sha256 !== stdioIdentity?.sha256 ||
				session.paseoStdioCandidate.provider !== stdioIdentity.provider ||
				session.paseoStdioCandidate.validUntil !== stdioIdentity.validUntil)
		)
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		if (
			(principalKind && principalKind !== "user") ||
			!binding.scope.userIds.includes(actorId)
		)
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		const wire = {
			process,
			instance: options.instance,
			decision: randomUUID(),
			issuedAt: Date.now(),
			operation,
		};
		const call = (
			message: { action: "acquire" } | { action: "release"; token: string },
		) =>
			(options.fetch ?? fetch)(url, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(10_000),
				headers: {
					authorization: `Bearer ${options.credential}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(
					PreviewCandidateDecisionRequestV1Schema.parse({
						...wire,
						...message,
					}),
				),
			});
		const response = await call({ action: "acquire" });
		if (!response.ok) throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		const { decision, token, receipt } =
			PreviewCandidateDecisionResponseV1Schema.parse(await response.json());
		const release = async () => {
			for (let retry = 0; retry < 3; retry++) {
				const reply = await call({ action: "release", token }).catch(
					() => undefined,
				);
				if (reply?.status === 204) return;
			}
			throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
		};
		try {
			if (decision !== wire.decision)
				throw new Error("PREVIEW_CANDIDATE_ADOPTION_UNAVAILABLE");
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
				(stdio &&
					(receipt.runtimeRevision !== stdio.target.runtimeRevision ||
						receipt.installed.runId !== String(stdio.target.installedRun) ||
						receipt.installed.attempt !==
							String(stdio.target.installedAttempt))) ||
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
				...(stdioIdentity && {
					paseoStdioCandidate: stdioIdentity,
					imageDigest: receipt.imageDigest,
				}),
				release,
			};
		} catch (error) {
			await release();
			throw error;
		}
	};
}
