import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	PaseoStdioCandidateIdentityV1Schema,
	PaseoStdioCandidateTargetV1Schema,
} from "@agent-infra/contracts/runtime";
import type { readPaseoStdioWithdrawalSessionsV1 } from "@agent-infra/platform-store";
import { createProductionConversationRuntimeResolverV2 } from "./conversation-deployment.js";

type ReadOriginals = (
	input: Parameters<typeof readPaseoStdioWithdrawalSessionsV1>[0],
) => ReturnType<typeof readPaseoStdioWithdrawalSessionsV1>;

const scopeSchema = PaseoStdioCandidateIdentityV1Schema.pick({
	sha256: true,
	validUntil: true,
});

/** The protected writer retains the full original target and scope across both reads. */
export async function verifyPaseoStdioWithdrawalHostsV1(
	input: Pick<
		Parameters<typeof createProductionConversationRuntimeResolverV2>[0],
		"workload" | "signing" | "serviceToken" | "connectionInstallBootstrap"
	> & {
		readonly targetInput: unknown;
		readonly scope: { readonly sha256: string; readonly validUntil: number };
		readonly expectedHostSet?: string;
		readonly signal: AbortSignal;
		readonly readOriginals: ReadOriginals;
	},
) {
	const { workload, signal, expectedHostSet } = input;
	const unavailable = () => new Error("PASEO_STDIO_WITHDRAWAL_UNAVAILABLE");
	try {
		const target = PaseoStdioCandidateTargetV1Schema.parse(input.targetInput);
		const scope = scopeSchema.parse(input.scope);
		signal.throwIfAborted();
		if (
			workload.policy.namespace !== `agent-infra-preview-${target.slot}` ||
			workload.paseoStdioCandidate ||
			(target.browserScopeSha256 && workload.claudePaseoCandidate) ||
			(expectedHostSet !== undefined && Date.now() < scope.validUntil)
		)
			throw unavailable();

		const read = () =>
			input.readOriginals({ databaseUrl: workload.databaseUrl, target, scope });
		const originals = await read();
		signal.throwIfAborted();
		const sha256 = createHash("sha256")
			.update(JSON.stringify({ target, scope, originals }))
			.digest("hex");
		if (expectedHostSet === undefined)
			return { sha256, checked: originals.length };
		if (expectedHostSet !== sha256) throw unavailable();

		const resolve = createProductionConversationRuntimeResolverV2({
			workload,
			signing: input.signing,
			serviceToken: input.serviceToken,
			withdrawalValidUntil: scope.validUntil,
			...(input.connectionInstallBootstrap && {
				connectionInstallBootstrap: input.connectionInstallBootstrap,
			}),
		});
		for (const { state, registeredRuntime } of originals) {
			signal.throwIfAborted();
			const { sandbox } = state;
			const route = await resolve({
				agentId: sandbox.agentId,
				conversationId: sandbox.sessionId,
				principal: sandbox.principal,
				sessionGeneration: sandbox.generation,
				signal,
				purpose: "control",
				command: "session.status",
				workload: null,
				sandboxResource: state,
				registeredRuntime,
				...(state.controlSource && { archiveRecovery: true as const }),
			});
			if (
				state.controlSource ? !route.archiveTarget : !route.originalStatusOnly
			)
				throw unavailable();
		}
		const current = await read();
		signal.throwIfAborted();
		if (!isDeepStrictEqual(originals, current)) throw unavailable();
		return { sha256, checked: originals.length };
	} catch {
		throw unavailable();
	}
}
