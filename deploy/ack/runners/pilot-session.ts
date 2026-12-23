import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { OwnerQuery } from "../pilot-current-source.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotJson, pilotNamespace } from "../pilot-version.ts";
import { approvedVersion, type checkedHistory } from "./pilot-custody.ts";
import type { controlClient } from "./pilot-control.ts";

export const sessionName = "pilot-deployment-execution";
export const sessionApi = "coordination.k8s.io/v1";
export const sessionKey = "agent-infra.agora.io/pilot-execution";
type Client = ReturnType<typeof controlClient>;

export function session(io: Client) {
	const lease = io.get("lease",sessionName,pilotNamespace);
	const meta = lease.metadata;
	assert(lease.kind === "Lease" && lease.apiVersion === sessionApi && meta.name === sessionName &&
		meta.namespace === pilotNamespace && meta.uid && meta.resourceVersion && !meta.deletionTimestamp &&
		!meta.ownerReferences?.length);
	const value = pilotJson(meta.annotations[sessionKey]);
	assert(value.installation === io.config.installation && value.issuer === io.config.subjects.installer &&
		value.operation === lease.spec.holderIdentity);
	return {lease,value};
}

// A short, live execution lease is maintained only by the external installer.
// It is never an alternative authority for the approved version or ledger.
export function executionEvidence(io: Client,request: OwnerQuery,approval: ReturnType<Client["read"]>,
	history: ReturnType<typeof checkedHistory>) {
	const {lease,value} = session(io);
	const {grant,approved,observed,nativeAttempt,previous} = value;
	const operation = request.operation;
	assert(operation === value.operation && grant.useOperation === operation && grant.operation !== operation &&
		value.leaseUid === lease.metadata.uid && approved.leaseUid === value.receipt.uid && isDeepStrictEqual(history.location.tip,grant.witness));
	const entry = history.versions.get(grant.binding.version);
	const item = approvedVersion(approval,grant.operation);
	const content = item.content;
	assert(entry?.state === "confirmed" && entry.operation === grant.operation && entry.uid === grant.createdUid &&
		content && item.version === grant.binding.version && content.sha256 === grant.sha256 &&
		content.scopeSha256 === grant.scopeSha256 && content.planSha256 === grant.planSha256 &&
		grant.binding.installationId === io.config.installation && grant.binding.clusterUid === io.config.clusterUid &&
		grant.namespaceUid === io.config.namespaceUid);
	const issuedAt = Date.now();
	const witness = history.location.tip;
	const permit = pilotDigest(JSON.stringify(grant));
	if (request.action.startsWith("lease-")) {
		assert(io.role === "installer" && ["lease-verify","lease-withdraw","lease-reconcile"].includes(request.action));
		return {...request,decision:"approved",issuedAt,expires:issuedAt+15000,witness,version:item.version,
			records:{permit,receipt:pilotDigest(JSON.stringify(value.receipt))}};
	}
	assert(io.role === "observer" && approved.pid===1 && item.state === "approved" && value.state === "active" &&
		["launch","receive","closed"].includes(request.action.split("-")[1]!));
	const phase = request.action.split("-")[1]!;
	const expires = Math.min(item.expires,grant.expires,Date.parse(lease.spec.renewTime)+lease.spec.leaseDurationSeconds*1000);
	assert(Number.isSafeInteger(lease.spec.leaseDurationSeconds) && lease.spec.leaseDurationSeconds > 0 &&
		lease.spec.leaseDurationSeconds <= 60 && Date.parse(lease.spec.renewTime) <= issuedAt);
	checkPilotWindow(Math.max(item.notBefore,grant.notBefore),expires);
	const versionApproval = {original:{operation:grant.operation,binding:grant.binding,sha256:grant.sha256,
		scopeSha256:grant.scopeSha256,planSha256:grant.planSha256,namespaceUid:grant.namespaceUid,uid:entry.uid},
		decision:item.state,notBefore:item.notBefore,expires:item.expires,scope:content.scope};
	const usage = {operation,installationId:io.config.installation,state:value.usage,attempt:grant.execution,previous};
	assert(isDeepStrictEqual(lease, session(io).lease));
	if (request.action.startsWith("execution-")) return {operation,phase,nonce:request.nonce,issuedAt,expires,
		repository:value.repository,workflow:value.workflow,execution:grant.execution,approved,observed,nativeAttempt,versionApproval,usage};
	return {...request,decision:"approved",issuedAt,expires,witness,version:item.version,records:{
		permit,publication:grant.execution.releaseSha256,unit:pilotDigest(JSON.stringify(approved)),
		installation:io.config.installation,original:grant.operation,approval:pilotDigest(JSON.stringify(versionApproval)),
		usage:pilotDigest(JSON.stringify(usage)),
	}};
}
