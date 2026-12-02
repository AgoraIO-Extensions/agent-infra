import { isDeepStrictEqual } from "node:util";
import type { RuntimeBrowserCapabilityProbeEvidenceV1 } from "@agent-infra/contracts/runtime";
import type {
	BrowserCapabilityBindingV1,
	BrowserCapabilityDeclarationV1,
	WorkloadReadinessRequestV1,
} from "@agent-infra/contracts/runtime";

type BrowserAssembly = {
	readonly declaration: BrowserCapabilityDeclarationV1;
	readonly binding: BrowserCapabilityBindingV1;
	readonly manifestDigest: string;
	readonly probe: RuntimeBrowserCapabilityProbeEvidenceV1;
	readonly browserRelease?: WorkloadReadinessRequestV1["browserRelease"];
};
type ReceiptRequestBinding = Omit<BrowserCapabilityBindingV1, "sessionId"> & {
	readonly conversationId: string;
};

/**
 * Refresh only the evidence used by an original browser receipt read. The
 * binding is taken from the signed readiness assembly; request fields can only
 * prove equality and never select a new Session. The returned evidence is used
 * by the existing verify-only GET path; it cannot create a new confirmation or
 * replay the original POST.
 */
export async function refreshBrowserReceiptAssemblyV1(input: {
	readonly assembly: BrowserAssembly;
	readonly requestBinding: ReceiptRequestBinding;
	readonly probe: (input: {
		readonly declaration: BrowserAssembly["declaration"];
		readonly binding: BrowserAssembly["binding"];
		readonly signal: AbortSignal;
	}) => Promise<RuntimeBrowserCapabilityProbeEvidenceV1 | undefined>;
}): Promise<BrowserAssembly | undefined> {
	const admitted = input.assembly.binding;
	const requestedDigest = input.requestBinding.imageDigest.split("@").at(-1);
	if (
		admitted.agentId !== input.requestBinding.agentId ||
		admitted.sessionId !== input.requestBinding.conversationId ||
		admitted.sessionGeneration !== input.requestBinding.sessionGeneration ||
		admitted.resourceFence !== input.requestBinding.resourceFence ||
		admitted.workloadRevision !== input.requestBinding.workloadRevision ||
		admitted.imageDigest !== requestedDigest
	)
		return undefined;
	try {
		const evidence = await input.probe({
			declaration: input.assembly.declaration,
			binding: admitted,
			signal: AbortSignal.timeout(10_000),
		});
		if (!evidence || !isDeepStrictEqual(evidence.binding, admitted))
			return undefined;
		return { ...input.assembly, probe: evidence };
	} catch {
		return input.assembly;
	}
}
