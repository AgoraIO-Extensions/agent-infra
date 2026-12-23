import assert from "node:assert/strict";
import { pilotDigest, pilotKey, pilotNamespace } from "../pilot-version.ts";
import { uuid } from "./pilot-control.ts";
import { isDeepStrictEqual } from "node:util";

type Original = {
	operation:string; version:string; installer:string; planSha256:string; sha256:string;
	scopeSha256:string; namespaceUid:string; clusterUid:string;
};

export function creationIntent(input:Original) {
	const {operation,version,planSha256,sha256,scopeSha256,namespaceUid}=input;
	return pilotDigest(JSON.stringify({protocol:"pilot-create-v2",name:pilotKey(version),operation,
		planSha256,sha256,scopeSha256,namespaceUid}));
}

// Trusted, redacted projection of the original API server's successful CREATE.
// Neither a subsequent GET nor the writer's local response can mint this receipt.
export function originalCreation(input:Original, intent:string, audit:any) {
	const {auditId, uid, resourceVersion, createdAt} = audit;
	assert(intent === creationIntent(input) && isDeepStrictEqual(audit, {
		stage: "ResponseComplete", verb: "create", code: 201, auditId, uid, resourceVersion, createdAt,
		clusterUid: input.clusterUid, namespaceUid: input.namespaceUid, namespace: pilotNamespace,
		resource: "secrets", name: pilotKey(input.version), user: input.installer,
		operation: input.operation, planSha256: input.planSha256,
	}) && typeof auditId === "string" && uuid.test(auditId) &&
		typeof audit.uid==="string" && /^[a-zA-Z0-9-]{1,128}$/u.test(audit.uid) &&
		typeof audit.resourceVersion==="string" && audit.resourceVersion.length>0 &&
		Number.isSafeInteger(audit.createdAt) && audit.createdAt>0 && audit.createdAt<=Date.now());
	return {uid:audit.uid as string,resourceVersion:audit.resourceVersion as string};
}
