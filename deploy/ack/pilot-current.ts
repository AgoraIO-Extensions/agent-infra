import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { pilotDigest, pilotKey, pilotSha256, pilotJson } from "./pilot-version.ts";

import { pilotWitnessOwner, queryPilotCustodian } from "./pilot-current-source.ts";

type Tip = { sequence: number; sha256: string };
type Scope = { action: string; version: string; operation: string; witness: Tip; records: Record<string, string> };

export function checkPilotWindow(notBefore: number, expires: number) {
	const now = Date.now();
	assert(Number.isSafeInteger(notBefore) && Number.isSafeInteger(expires) && notBefore >= 0 &&
		notBefore < expires && notBefore <= now && now < expires, "PILOT_WINDOW_INVALID");
}

// Only the operation locator, action and a new challenge leave this process.
// The independently controlled query must resolve the binding and original
// records, not echo data supplied by the writer.
export function currentPilotEvidence(action: string, operation: string, version: string, witness: Tip,
	records: Record<string, string> = {}) {
	try {
		assert(typeof operation === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(operation));
		pilotKey(version);
		assert(Number.isSafeInteger(witness.sequence) && witness.sequence >= 0 &&
			typeof witness.sha256 === "string" && pilotSha256.test(witness.sha256));
		const request: Scope = { action, operation, version, witness, records };
		const nonce = randomBytes(32).toString("hex");
		const started = Date.now();
		const rows = queryPilotCustodian({ operation, action, nonce });
		assert(Array.isArray(rows) && rows.length === 1);
		const { issuedAt, expires, decision, nonce: returned, ...observed } = rows[0];
		assert(returned === nonce && decision === "approved" && isDeepStrictEqual(observed, request));
		assert(issuedAt >= started);
		checkPilotWindow(issuedAt, expires);
	} catch { throw new Error("PILOT_CURRENT_EVIDENCE_UNAVAILABLE"); }
}

export type WitnessLocation = {
	name: string; uid: string; resourceVersion: string; owner: string; tip: Tip;
};
export type WitnessOwner = {
	read(): Promise<WitnessLocation>;
	// The owner supplies its own original history, never the local backup.
	history(through: number): Promise<string[]>;
	advance(previous: WitnessLocation, next: Tip): Promise<void>;
};

// An owner-side CAS, outside the writer's local log. Advance one validated
// event at most, and only from the original location/version. If a reply is
// lost, reconcile only. Seeing the old value never licenses another advance.
export async function advancePilotWitness(mode: "advance" | "reconcile", original: WitnessLocation,
	record: string) {
	try {
		const authority = pilotWitnessOwner();
		const expected = structuredClone(original);
		const { applyPilotEvent } = await import("./runners/pilot-registration.ts");
		const previous = await authority.history(expected.tip.sequence);
		assert(previous.length === expected.tip.sequence &&
			[expected.name, expected.uid, expected.resourceVersion, expected.owner].every(v => typeof v === "string" && v) &&
			pilotSha256.test(expected.tip.sha256));
		// The authority already checked the full prefix against its fixed origin.
		let head = previous.length ? pilotJson(previous[0]!).sha256 : expected.tip.sha256;
		assert(typeof head==="string" && pilotSha256.test(head) && (previous.length || head!=="0".repeat(64)));
		const versions = new Map();
		const operations = new Map();
		for (const [index,text] of [...previous, record].entries()) {
			if (index === previous.length) assert(head === expected.tip.sha256);
			const {sequence,sha256,event} = pilotJson(text);
			assert(sequence === index + 1 && sha256 === head && JSON.stringify({sequence,sha256,event}) === text);
			applyPilotEvent(versions,operations,event);
			head = pilotDigest(text);
		}
		const next = { sequence: expected.tip.sequence + 1, sha256: head };
		const { operation, version } = pilotJson(record).event;
		const records = { location: pilotDigest(JSON.stringify(expected)), successor: next.sha256 };
		if (mode === "advance") {
			assert(isDeepStrictEqual(await authority.read(), expected));
			currentPilotEvidence("advance", operation, version, expected.tip, records);
			try { await authority.advance(structuredClone(expected), next); }
			catch { /* This call will only read back the original location. */ }
		} else assert(mode === "reconcile");
		const value = await authority.read();
		assert(typeof value.resourceVersion === "string" && value.resourceVersion && value.resourceVersion !== expected.resourceVersion &&
			isDeepStrictEqual(value, { ...expected, resourceVersion: value.resourceVersion, tip: next }));
		currentPilotEvidence("reconcile", operation, version, next, records);
		return value;
	} catch { throw new Error("PILOT_WITNESS_UNKNOWN"); }
}
