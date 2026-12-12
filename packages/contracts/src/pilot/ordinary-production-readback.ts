type OrdinaryReadbackCandidate = {
	sourceSha: string;
	version?: string;
	renderSha256: string;
};

export type OrdinaryReadbackScopeV1 = {
	run: string;
	attempt: string;
	dispatchSha: string;
	phase: "plan" | "apply";
	purpose: "gate" | "verify";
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
);

const digest = async (fields: unknown[]) => {
	const bytes = new TextEncoder().encode(JSON.stringify(fields));
	const hash = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
};

export const ordinaryReadbackPlanPrefixV1 = (attempt: string) =>
	`ordinary-readback-selected-${attempt}-`;

export async function ordinaryReadbackPlanNameV1(
	scope: OrdinaryReadbackScopeV1,
) {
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
			: [...scope.workerUids].sort();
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
