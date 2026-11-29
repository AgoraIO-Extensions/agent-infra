import { isDeepStrictEqual } from "node:util";

// Only these deployment configuration fields feed the Worker's NetworkPolicy renderer.
export function workerNetworkFields(module) {
	const policy = module.workloadInput?.policy;
	if (!policy || typeof policy !== "object") throw new Error("WORKER_NETWORK_CONFIGURATION_INVALID");
	const egress = {};
	for (const key of ["nativeEgress", "modelEgress", "connectionEgress", "nativeMetadataWorkerEgress", "fileExchangeEgress", "workspaceSnapshotEgress", "dnsEgress"]) {
		if (policy[key] !== undefined) egress[key] = policy[key];
	}
	const gateway = module.nativeMetadataGateway;
	return {
		...(module.maintenanceAcsNetworkEvidence === undefined ? {} : { maintenanceAcsNetworkEvidence: module.maintenanceAcsNetworkEvidence }),
		workerSelector: policy.workerSelector,
		routeNamespace: policy.routeNamespace,
		routeSelector: policy.routeSelector,
		platformApiSelector: policy.platformApiSelector,
		workspaceSnapshotProjection: typeof module.workloadInput.workspaceSnapshotResolver?.project === "function",
		egress,
		runtimeAuth: policy.runtimeAuth === undefined ? undefined : { fileExchangeOrigin: policy.runtimeAuth.fileExchangeOrigin },
		nativeMetadataGateway: gateway == null ? undefined : { port: gateway.port },
	};
}

export function assertWorkerNetworkFields(actual, declared) {
	if (!isDeepStrictEqual(workerNetworkFields(actual), workerNetworkFields(declared))) {
		throw new Error("WORKER_NETWORK_CONFIGURATION_MISMATCH");
	}
}
