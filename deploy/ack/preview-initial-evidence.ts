import assert from "node:assert/strict";
import { networkPolicySpecSha256V1 } from "../../packages/platform-core/src/workload-network-policy.ts";
import { p3ProbeConfig, p3ProbePath, parseNetworkPolicyEvidence, verifyNetworkPolicyEvidenceTime } from "./networkpolicy-evidence.ts";
import type { PreviewConfigurationPackageV1 } from "./preview-configuration-package.ts";
import { assertP3InstallInputs, p3Application, p3Deadline } from "./preview-p3-sequence.ts";
import { checkP3Installation, currentP3Scope, reviewedP3Window, type P3Action, type P3Scope } from "./preview-p3-scope.ts";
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

// The old window never moves. A later install must independently read the
// reviewed addition before opening any protected input in this process.
export function initialScope(executorSha: string, action: P3Action) {
	return Date.now() < p3Deadline ? undefined : currentP3Scope(executorSha, action);
}

export function checkInitialPackage(value: PreviewConfigurationPackageV1, scope: P3Scope) {
	assertP3InstallInputs(value);
	const { clusterUid } = initialProbeSource(value);
	checkP3Installation(scope, clusterUid, value.namespaceUid!, value.installationId);
	const spec = JSON.parse(Buffer.from(value.files["environments/p3/deploy-materials.json"]!, "base64").toString("utf8"));
	assert(value.slot === "p3" && value.namespace === "agent-infra-preview-p3" && value.version === scope.configurationVersion &&
		spec.schemaVersion === 1 && spec.slot === value.slot && spec.namespace === value.namespace &&
		spec.namespaceUid === value.namespaceUid && spec.installationId === value.installationId &&
		spec.version === scope.materialVersion, initialInvalid);
}

export type InitialWindow = { deadline: number; check: () => void; reviewId?: string };

// Only the startup writer and its bootstrap share this module instance.
// Helm and measurement must read their own scope, never import this grant.
const applyPackages = new WeakMap<InitialWindow, P3Scope>();

export function checkInitialApply(window: InitialWindow, executorSha: string, clusterUid: string, namespaceUid: string, installationId: string) {
	const scope = applyPackages.get(window);
	if (scope) {
		assert(scope.executorSha === executorSha && scope.reviewId === window.reviewId, initialInvalid);
		checkP3Installation(scope, clusterUid, namespaceUid, installationId);
	} else assert(Date.now() < p3Deadline, initialInvalid);
	window.check();
}

// Each process starts from the same protected package. Only the original
// install uses this bound. Later stages retain their own admission checks.
export function initialPackageWindow(value: PreviewConfigurationPackageV1, applicationSha: string, executorSha: string, scope?: P3Scope) {
	if (scope) {
		assert(scope.executorSha === executorSha && scope.sourceSha === applicationSha, initialInvalid);
		checkInitialPackage(value, scope);
	}
	const evidence = verifyInitialEvidence(value, applicationSha, executorSha);
	const until = Date.parse(evidence.expiresAt);
	const window = scope ? reviewedP3Window(scope, until) : initialWriteWindow(Math.min(p3Deadline, until));
	if (scope?.action === "apply") applyPackages.set(window, scope);
	return { evidence, window };
}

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
