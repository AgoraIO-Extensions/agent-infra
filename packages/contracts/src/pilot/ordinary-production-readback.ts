type OrdinaryReadbackCandidate = {
	sourceSha: string;
	version?: string;
	renderSha256: string;
};

type NetworkManifest = {
	revision: number;
	sha256: string;
};

type NetworkMountReadbackScope = {
	purpose: "network-mounts";
	deploymentCommit: string;
	executorTree: string;
	history: NetworkManifest;
	liveManifestSha256: string;
	workerSetSha256: string;
	inventorySha256: string;
} & (
	| {
			command: "deploy" | "diff";
			direction: "upgrade" | "atomic-recovery";
			candidate: OrdinaryReadbackCandidate;
			recovery: NetworkManifest;
	  }
	| { command: "rollback"; direction: "rollback"; recovery: NetworkManifest }
);

export type OrdinaryReadbackScopeV1 = {
	run: string;
	attempt: string;
	dispatchSha: string;
	phase: "plan" | "apply";
	purpose: "gate" | "verify" | "network-mounts";
	registration: string;
	target: {
		namespace: string;
		release: string;
		namespaceUid: string;
		revision: number;
		manifestRevision: number;
		sourceSha: string;
	};
} & (
	| { purpose: "gate"; candidate: OrdinaryReadbackCandidate }
	| { purpose: "verify"; workerUids: string[] }
	| NetworkMountReadbackScope
);

const digest = async (fields: unknown[]) => {
	const bytes = new TextEncoder().encode(JSON.stringify(fields));
	const hash = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
};

export const ordinaryReadbackPlanPrefixV1 = (
	attempt: string,
	purpose = "gate",
) =>
	purpose === "network-mounts"
		? `network-mounts-selected-${attempt}-`
		: `ordinary-readback-selected-${attempt}-`;

export const ordinaryReadbackAudienceV1 = (
	purpose: string,
	requestSha256: string,
) =>
	purpose === "network-mounts"
		? `agent-infra:production-network-mounts:v1:${requestSha256}`
		: `agent-infra:ordinary-production-readback:v1:${requestSha256}`;

export async function ordinaryReadbackPlanNameV1(
	scope: OrdinaryReadbackScopeV1,
) {
	if (scope.purpose === "network-mounts") {
		return (
			ordinaryReadbackPlanPrefixV1(scope.attempt, scope.purpose) +
			(await digest([
				scope.run,
				scope.dispatchSha,
				scope.executorTree,
				scope.deploymentCommit,
				scope.command,
				scope.target,
				scope.history,
				scope.liveManifestSha256,
				scope.workerSetSha256,
				scope.inventorySha256,
				scope.recovery,
				scope.command === "rollback"
					? null
					: [scope.candidate.sourceSha, scope.candidate.version ?? null],
			]))
		);
	}
	if (scope.purpose !== "gate")
		throw new Error("ORDINARY_READBACK_GATE_REQUIRED");
	return (
		ordinaryReadbackPlanPrefixV1(scope.attempt) +
		(await digest([
			scope.run,
			scope.dispatchSha,
			scope.target.namespace,
			scope.target.release,
			scope.target.namespaceUid,
			scope.candidate.sourceSha,
			scope.candidate.version ?? null,
		]))
	);
}

export async function ordinaryReadbackScopeNameV1(
	scope: OrdinaryReadbackScopeV1,
) {
	const { target } = scope;
	const requested =
		scope.purpose === "gate"
			? [
					scope.candidate.sourceSha,
					scope.candidate.version ?? null,
					scope.candidate.renderSha256,
				]
			: scope.purpose === "verify"
				? [...scope.workerUids].sort()
				: [
						await ordinaryReadbackPlanNameV1(scope),
						scope.direction,
						scope.workerSetSha256,
						scope.inventorySha256,
						scope.command === "rollback" ? null : scope.candidate.renderSha256,
					];
	return (
		`ordinary-readback-scope-${scope.attempt}-${scope.phase}-` +
		(await digest([
			scope.run,
			scope.dispatchSha,
			scope.purpose,
			scope.registration,
			target.namespace,
			target.release,
			target.namespaceUid,
			target.revision,
			target.manifestRevision,
			target.sourceSha,
			requested,
		]))
	);
}

export async function networkMountsPlanProcessPrefixV1(
	scope: OrdinaryReadbackScopeV1,
) {
	if (scope.purpose !== "network-mounts")
		throw new Error("NETWORK_MOUNTS_SCOPE_REQUIRED");
	return `network-mounts-processes-${await ordinaryReadbackPlanNameV1(scope)}-`;
}
