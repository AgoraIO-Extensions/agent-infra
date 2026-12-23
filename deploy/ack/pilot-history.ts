import assert from "node:assert/strict";

const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const atom = (v:unknown) => typeof v==="string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(v);
const index = (v:unknown) => typeof v==="string" && /^[1-9]\d*$/u.test(v);

export function checkPastExecutions(previous:any[]) {
	assert(Array.isArray(previous));
	const used = new Set<string>();
	for(const item of previous) {
		assert(typeof item.operation==="string" && id.test(item.operation) && index(item.run) && index(item.attempt) &&
			atom(item.podUid) && item.removedPodUid===item.podUid);
		const unissued=item.authorization==="not-issued";
		if(unissued) {
			assert(["failure","cancelled","timed_out"].includes(item.conclusion) &&
				atom(item.scaleUid) && item.removedScaleUid===item.scaleUid &&
				!Object.hasOwn(item,"leaseUid") && !Object.hasOwn(item,"removedLeaseUid"));
		} else {
			assert(atom(item.leaseUid) && item.removedLeaseUid===item.leaseUid &&
				(item.authorization==="withdrawn" || (item.authorization==="expired" &&
					Number.isSafeInteger(item.expires) && item.expires>0 && item.expires<=Date.now())));
		}
		for(const key of [item.operation,item.run+"/"+item.attempt,item.podUid,unissued?item.scaleUid:item.leaseUid]){
			assert(!used.has(key));
			used.add(key);
		}
	}
}
