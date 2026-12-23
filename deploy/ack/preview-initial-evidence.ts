import assert from "node:assert/strict";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import type { PreviewConfigurationPackageV1 } from "./preview-configuration-package.ts";
import { p3Application } from "./preview-p3-sequence.ts";

export const initialEvidenceFile = ".secrets/p3/evidence.json";
export const initialInvalid = "PREVIEW_INITIAL_NETWORK_INVALID";

// The version and every configuration byte are already fixed. The probe cannot
// depend on the evidence it is about to produce or on the later image release.
export function initialInputsSha256(value: PreviewConfigurationPackageV1) {
	const { [initialEvidenceFile]: _evidence, ...files } = value.files;
	return networkPolicySpecSha256V1({ ...value, files });
}

// Also used by the pre-Prepare job, which has no Helm or workspace dependencies.
export function verifyInitialEvidence(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string) {
	try {
		const evidence = parseNetworkPolicyEvidence(JSON.parse(Buffer.from(value.files[initialEvidenceFile]!, "base64").toString()));
		const binding = evidence.namespace.initialNetwork;
		const lane = JSON.parse(Buffer.from(value.files["environments/p3/lane.json"]!, "base64").toString());
		assert(applicationSha === p3Application && binding.applicationSha === applicationSha &&
			binding.executorSha === executorSha && binding.inputsSha256 === initialInputsSha256(value) &&
			evidence.cluster.kubeSystemNamespaceUid === lane.cluster.kubeSystemUid &&
			evidence.namespace.name === value.namespace && evidence.namespace.uid === value.namespaceUid &&
			evidence.probes.length && evidence.nodes.length);
		verifyNetworkPolicyEvidenceTime(evidence, Date.now());
		return evidence;
	} catch { throw new Error(initialInvalid); }
}
