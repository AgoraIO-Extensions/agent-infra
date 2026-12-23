import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { pilotDigest, pilotKey, pilotSha256 } from "../pilot-version.ts";

export const zero = "0".repeat(64);
export const commitment = (value:unknown) => pilotDigest(JSON.stringify(value));
export const validDigest = (value:unknown) => typeof value==="string" && pilotSha256.test(value) && value!==zero;

// This is a separately retained inventory, never an entry in the operation
// journal. An unregistered candidate has no reservation or operation ID.
export type Origin = {
	installation:string; clusterUid:string; namespaceUid:string; custodian:string;
	count:number; head:string|null; unresolved:never[]; inventorySha256:string; cutoverSha256:string;
	barredSha256:string; checkSha256:string; reviewSha256:string; decisionSha256:string;
};
export function originOf(value:any) {
	const {origin} = value;
	const {installation,clusterUid,namespaceUid,custodian} = value;
	const {count,head,inventorySha256,cutoverSha256,barredSha256,checkSha256,reviewSha256,decisionSha256} = origin;
	assert(isDeepStrictEqual(origin,{installation,clusterUid,namespaceUid,custodian,count,head,unresolved:[],inventorySha256,cutoverSha256,
		barredSha256,checkSha256,reviewSha256,decisionSha256}));
	const evidence=[inventorySha256,cutoverSha256,barredSha256,checkSha256,reviewSha256,decisionSha256];
	assert(evidence.every(validDigest) && new Set(evidence).size===evidence.length);
	assert(Number.isSafeInteger(count) && count>=0 && (count===0 ? head===null :
		validDigest(head) && value.events.length>=count && pilotDigest(value.events[count-1])===head));
	// Previously registered events keep their original encodings and links.
	// When there were none, the first real entry links to the inventory.
	return {origin:origin as Origin,seed:count===0 ? commitment(origin) : zero};
}

export function initialPin(value:any) {
	const {origin}=originOf(value);
	const originSha256=commitment(origin);
	return {sequence:origin.count,sha256:origin.head??originSha256,originSha256};
}

export function checkUnregistered(origin:Origin,version:string) {
	pilotKey(version);
	assert(pilotDigest(version)!==origin.barredSha256,"PILOT_VERSION_PERMANENTLY_BARRED");
}
