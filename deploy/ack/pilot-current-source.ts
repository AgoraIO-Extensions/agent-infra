// No approved independent live query exists in this installation. The
// production boundary cannot be selected by argv, a file, an environment
// variable or a caller-supplied verifier. Connecting it requires review of
// custody, authentication, anti-rollback and the sole authorized advancer.
export type OwnerQuery = {
	operation: string;
	action: string;
	nonce: string;
};
export function queryPilotCustodian(_request: OwnerQuery): unknown {
	throw new Error("PILOT_CURRENT_EVIDENCE_UNAVAILABLE");
}

// The independent location and sole conditional writer must also be chosen
// outside the process that maintains the local journal.
export function pilotWitnessOwner(): import("./pilot-current.ts").WitnessOwner {
	throw new Error("PILOT_WITNESS_UNKNOWN");
}
