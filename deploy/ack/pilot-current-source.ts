import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { checkPilotWindow } from "./pilot-current.ts";
import { approvedVersion, checkedHistory, installedWitness, witnessedCreation } from "./runners/pilot-custody.ts";
import { approvalName, controlClient, journalName, uuid } from "./runners/pilot-control.ts";
import { checkUnregistered } from "./runners/pilot-origin.ts";
import { executionEvidence } from "./runners/pilot-session.ts";

export type OwnerQuery = { operation: string; action: string; nonce: string };

// All inputs from the caller are locators or a freshness challenge. The
// independent cluster is queried on every decision, including reconciliation.
// An old local recovery image cannot provide either side of this comparison.
export function queryPilotCustodian(request: OwnerQuery): unknown {
	try {
		assert(uuid.test(request.operation) && /^[a-f0-9]{64}$/u.test(request.nonce));
		const io = controlClient();
		io.isolation();
		const first = io.read(approvalName);
		const journal = io.read(journalName);
		const history = checkedHistory(journal);
		const now = Date.now();
		let reply;
		if (/^(reader|execution|lease)-/u.test(request.action)) {
			reply = executionEvidence(io,request,first,history);
		} else {
			const item = approvedVersion(first,request.operation);
			checkUnregistered(history.origin,item.version);
			checkPilotWindow(item.notBefore,item.expires);
			const requested = item.permissions.filter(p => p.action === request.action && p.role === io.role);
			assert(requested.length === 1 && (!item.content || item.content.installer === io.config.subjects.writer));
			const records = {...requested[0]!.records};
			const entry = history.versions.get(item.version);
			assert(!entry || entry.operation === item.operation);
			if (request.action === "migrate") {
				assert(item.state==="reserved" && !entry && history.location.tip.sequence===history.origin.count &&
					io.role==="writer" && !Object.keys(records).length);
				assert(history.origin.count>0);
			}
			if (request.action === "calculate") assert(item.state === "reserved" && entry?.state === "reserved" &&
				(io.role === "custodian" || io.role === "writer"));
			if (request.action === "reserved") assert(!entry && item.state === "reserved" && !history.operations.has(item.operation));
			if (["submitted","verify","pilot-policy","pilot-prepare","pilot-intent","pilot-submit","pilot-observe","pilot-confirm"].includes(request.action)) {
				assert(item.state === "approved" && item.content);
				if (request.action !== "submitted") assert(records.plan === item.content.planSha256);
			}
			if (["pilot-intent","submitted"].includes(request.action)) assert(entry?.state === "reserved");
			if (["pilot-submit","pilot-observe"].includes(request.action)) assert(entry?.state === "submitted");
			if (request.action === "pilot-confirm") assert(entry?.state === "observed");
			if (["observed","confirmed"].includes(request.action)) {
				assert(item.state==="approved" && entry?.state===(request.action==="observed"?"submitted":"observed") &&
					entry.intent===records.intent);
				const created=witnessedCreation(io,item,entry.intent!);
				assert(!entry.uid || entry.uid===created.uid);
				records.uid=created.uid;
			}
			if (request.action === "requireTip") assert(entry?.state === "submitted" && entry.intent === records.intent);
			reply = { ...request, version:item.version, records, witness:history.location.tip,
				decision:"approved", issuedAt:now, expires:item.expires };
		}
		assert(isDeepStrictEqual(journal,io.read(journalName)) && isDeepStrictEqual(first,io.read(approvalName)));
		checkPilotWindow(reply.issuedAt,reply.expires);
		return [reply];
	} catch { throw new Error("PILOT_CURRENT_EVIDENCE_UNAVAILABLE"); }
}

export function pilotWitnessOwner(): import("./pilot-current.ts").WitnessOwner {
	return installedWitness();
}
