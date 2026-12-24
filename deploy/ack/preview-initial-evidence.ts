import assert from "node:assert/strict";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { p3ProbeConfig, p3ProbePath, parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import type { PreviewConfigurationPackageV1 } from "./preview-configuration-package.ts";
import { p3Application, p3Deadline } from "./preview-p3-sequence.ts";
import { previewReleasePullContext } from "./preview-release-pull.ts";

export const initialEvidenceFile = ".secrets/p3/evidence.json";
export const initialInvalid = "PREVIEW_INITIAL_NETWORK_INVALID";

// The version and every configuration byte are already fixed. The probe cannot
// depend on the evidence it is about to produce or on the later image release.
export function initialInputsSha256(value: PreviewConfigurationPackageV1) {
	const { [initialEvidenceFile]: _evidence, ...files } = value.files;
	return networkPolicySpecSha256V1({ ...value, files });
}

// This is the independent network receiver at the project root. Keep the
// ten release images in their original /preview/p3 scope.
export function initialProbeSource(value: PreviewConfigurationPackageV1) {
	const lane = JSON.parse(Buffer.from(value.files["environments/p3/lane.json"]!, "base64").toString());
	previewReleasePullContext(lane, "p3", "p3");
	return {
		clusterUid: lane.cluster.kubeSystemUid as string,
		pull: {
			probeImage: lane.images.pullPrefix + p3ProbePath,
			probePullSecret: lane.images.pullSecret as string,
			probeConfigDigest: p3ProbeConfig,
		},
	};
}

// Also used by the pre-Prepare job, which has no Helm or workspace dependencies.
export function verifyInitialEvidence(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string) {
	try {
		const evidence = parseNetworkPolicyEvidence(JSON.parse(Buffer.from(value.files[initialEvidenceFile]!, "base64").toString()));
		const binding = evidence.namespace.initialNetwork;
		const { clusterUid, pull } = initialProbeSource(value);
		// One ECI target per node. A partial set cannot stand in for the
		// measured group when the package is reopened without the run directory.
		const targets = new Set(evidence.probes.map(({ destination }: { destination: { nodeName: string } }) => destination.nodeName));
		assert(applicationSha === p3Application && binding.applicationSha === applicationSha &&
			evidence.placement.architecture === "amd64" && evidence.enforcer.runtime === "eci" &&
			evidence.placement.legacyUnplaced === "reject" && evidence.placement.computes === undefined &&
			binding.probeImage === pull.probeImage && binding.probePullSecret === pull.probePullSecret &&
			binding.probeConfigDigest === pull.probeConfigDigest &&
			binding.executorSha === executorSha && binding.inputsSha256 === initialInputsSha256(value) &&
			evidence.cluster.kubeSystemNamespaceUid === clusterUid &&
			evidence.namespace.name === value.namespace && evidence.namespace.uid === value.namespaceUid &&
			targets.size && targets.size === evidence.probes.length && targets.size === evidence.nodes.length);
		verifyNetworkPolicyEvidenceTime(evidence, Date.now());
		return evidence;
	} catch { throw new Error(initialInvalid); }
}

// Each process starts from the same protected package. Only the original
// install uses this bound. Later stages retain their own admission checks.
export function initialPackageWindow(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string) {
	const evidence = verifyInitialEvidence(value, applicationSha, executorSha);
	return { evidence, window: initialWriteWindow(Math.min(p3Deadline, Date.parse(evidence.expiresAt))) };
}

export type InitialWindow = ReturnType<typeof initialWriteWindow>;

// This is an upper bound for starting a new operation. Never shorten a
// submitted operation's own wait, result readback or ownership cleanup.
export function initialWriteWindow(deadline: number) {
	const check = () => assert(Number.isSafeInteger(deadline) && deadline <= p3Deadline && Date.now() < deadline, initialInvalid);
	check();
	return { deadline, check };
}

// Only the protected preview measurement and its private runner receive this
// bound. A child can stop a write, never renew the parent's window.
export function initialPreflightWindow(job: { namespace: string; sourceCommit: string }, value: string) {
	assert(job.namespace === "agent-infra-preview-p3" && job.sourceCommit === p3Application &&
		/^[1-9]\d{12}$/u.test(value), initialInvalid);
	return initialWriteWindow(Number(value));
}
