export const isolatedMaintenanceNamespace = "ack-community-m1-4405";

export class MaintenanceError extends Error {}
const sourceCommitPattern = /^[a-f0-9]{40}$/u;

export type Target = { namespace: string; namespaceUid: string; clusterUid: string; installationId: string };

type Namespace = {
	metadata?: { name?: string; uid?: string; labels?: Record<string, string>; deletionTimestamp?: string };
};

export function assertTarget(target: Target, sourceCommit: string, cluster: Namespace, installed: Namespace) {
	const namespace = isolatedMaintenanceNamespace;
	const labels = installed.metadata?.labels;
	if (!(sourceCommitPattern.test(sourceCommit) && target.namespace === namespace && installed.metadata?.name === namespace &&
		typeof target.namespaceUid === "string" && target.namespaceUid !== "" && target.namespaceUid === installed.metadata.uid &&
		typeof target.clusterUid === "string" && target.clusterUid !== "" && target.clusterUid === cluster.metadata?.uid &&
		typeof target.installationId === "string" && target.installationId !== "" &&
		target.installationId === labels?.["agent-infra.agora.io/bootstrap-id"] &&
		!cluster.metadata.deletionTimestamp && !installed.metadata.deletionTimestamp)) {
		throw new MaintenanceError("ACK_4405_TARGET_MISMATCH");
	}
	return { namespace, namespaceUid: target.namespaceUid, clusterUid: target.clusterUid, installationId: target.installationId, sourceCommit };
}
