// Isolated process only: replace the absent external custodian, never a
// production decision or the caller's view of the local history.
import { registerHooks } from "node:module";

const source = new URL(
	"../../deploy/ack/pilot-current-source.ts",
	import.meta.url,
).href;
registerHooks({
	resolve(specifier, context, next) {
		const result = next(specifier, context);
		return result.url === source
			? { url: import.meta.url, shortCircuit: true }
			: result;
	},
});
let remote;
export function useWitness(value) {
	remote = value;
}
export function pilotWitnessOwner() {
	if (!remote) throw Error("synthetic witness unavailable");
	return remote;
}
let resolveOriginal;
export function selectCustodian(lookup) {
	resolveOriginal = lookup;
}
export function queryPilotCustodian(request) {
	if (!resolveOriginal) throw Error("synthetic custodian unavailable");
	return resolveOriginal(request);
}
export function reply(request, version, witness, records = {}, changes = {}) {
	return {
		...request,
		version,
		witness: structuredClone(witness),
		records,
		decision: "approved",
		issuedAt: Date.now(),
		expires: Date.now() + 30000,
		...changes,
	};
}
