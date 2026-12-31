import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { OwnerQuery } from "../pilot-current-source.ts";
import { pilotReaderAccess } from "./pilot-reader-access.ts";
import { pilotJob } from "../pilot-release.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotJson, pilotNamespace } from "../pilot-version.ts";
import { approvedVersion, type checkedHistory } from "./pilot-custody.ts";
import type { controlClient } from "./pilot-control.ts";

export const sessionName = "pilot-deployment-execution";
export const sessionApi = "coordination.k8s.io/v1";
export const sessionKey = "agent-infra.agora.io/pilot-execution";
type Client = ReturnType<typeof controlClient>;

export function session(io: Client) {
	return checkedSession(io.config,io.get("lease",sessionName,pilotNamespace));
}

export function checkedSession(config: Client["config"],lease:any) {
	const meta = lease.metadata;
	assert(lease.kind === "Lease" && lease.apiVersion === sessionApi && meta.name === sessionName &&
		meta.namespace === pilotNamespace && meta.uid && meta.resourceVersion && !meta.deletionTimestamp &&
		!meta.ownerReferences?.length);
	const value = pilotJson(meta.annotations[sessionKey]);
	assert(value.installation === config.installation && value.issuer === config.subjects.installer &&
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
	const leaseQuery = request.action.startsWith("lease-");
	const cleanup = ["lease-withdraw","lease-reconcile"].includes(request.action);
	assert(value.state === "active" && value.receipt.owner === io.config.subjects.installer &&
		approved.pid === 1 && approved.program === grant.program);
	// Withdrawal is an independent, narrowly scoped cleanup. Revoking the
	// version or losing the heartbeat must never turn it into a new grant.
	let expires = issuedAt + 15000;
	if (!cleanup) {
		assert(item.state === "approved" && Number.isSafeInteger(lease.spec.leaseDurationSeconds) &&
			lease.spec.leaseDurationSeconds > 0 && lease.spec.leaseDurationSeconds <= 60);
		const renewal = Date.parse(lease.spec.renewTime);
		assert(renewal <= issuedAt && renewal >= grant.notBefore &&
			grant.notBefore >= item.notBefore && grant.expires <= item.expires);
		expires = Math.min(item.expires,grant.expires,renewal+lease.spec.leaseDurationSeconds*1000);
		checkPilotWindow(grant.notBefore,expires);
	}
	if (leaseQuery) {
		assert(io.role === "installer" && (cleanup || request.action === "lease-verify"));
		if (!cleanup) {
			const {role} = pilotReaderAccess(grant);
			const original = value.rights.filter((r:{kind:string;name:string;namespace:string}) =>
				r.kind === role.kind && r.name === role.metadata.name && r.namespace === pilotNamespace);
			const live = io.get("role",role.metadata.name,pilotNamespace);
			assert(original.length === 1 && live.metadata.uid === original[0].uid &&
				live.metadata.resourceVersion === original[0].resourceVersion && !live.metadata.deletionTimestamp &&
				isDeepStrictEqual(live.rules,role.rules));
			const execution = grant.execution;
			const job = pilotJob({GITHUB_RUN_ID:execution.run,GITHUB_RUN_ATTEMPT:execution.attempt,
				GITHUB_SHA:execution.workflowSha},{json:()=>nativeAttempt});
			assert(job === execution.job && nativeAttempt.jobs[0].runner_id === approved.runnerId &&
				nativeAttempt.jobs[0].runner_name === approved.runnerName &&
				value.usage === "claimed" && observed.state === "running" && observed.leaseState === "unclaimed" &&
				isDeepStrictEqual(observed.unit,approved) && value.instance.podUid === approved.podUid &&
				value.instance.containerId === approved.containerId && value.bridge.podUid === approved.podUid &&
				isDeepStrictEqual(observed.credentialReaders,[approved.processId]) &&
				isDeepStrictEqual(observed.materialReaders,[approved.processId]) && isDeepStrictEqual(observed.sharedMounts,[]));
		} else assert(value.usage === "claimed" || (request.action === "lease-reconcile" && value.usage === "withdrawn"));
		assert(isDeepStrictEqual(lease,session(io).lease));
		return {...request,decision:"approved",issuedAt,expires,witness,version:item.version,
			records:{permit,receipt:pilotDigest(JSON.stringify(value.receipt))}};
	}
	assert(io.role === "observer" && ["launch","receive","closed"].includes(request.action.split("-")[1]!));
	const phase = request.action.split("-")[1]!;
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
