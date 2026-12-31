import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { checkPilotWindow } from "../pilot-current.ts";
import { exact } from "./pilot-initial-auth.ts";
import type { InitialChannel } from "./pilot-initial-channel.ts";
import { verifySharedPool } from "./pilot-cutover.ts";
import { poolIdentity, poolInventory, readInitialRole } from "./pilot-initial-https.ts";
import { initialMaterial, initialControl, requireCleanCheckpoint } from "./pilot-initial.ts";
import { uuid } from "./pilot-control.ts";
import { commitment, validDigest } from "./pilot-origin.ts";
import { localSource } from "./pilot-registration.ts";
import { pins, type Material } from "./pilot-initial-records.ts";
import { installInitial } from "./pilot-initial-install.ts";

function bounded<T extends {notBefore:number;expires:number}>(channel:InitialChannel,m:Material,source:T):T {
	checkPilotWindow(source.notBefore,source.expires);
	return {...source,expires:Math.min(source.expires,channel.deadline,m.plan.expires,m.checkpoint!.validUntil)};
}

async function pool(channel:InitialChannel) {
	const {access,repository}=channel.originals.audit;
	const material=initialMaterial();
	const {control,checkpoint,plan}=material;
	assert(!material.legacy && checkpoint && channel.grant.role==="installer" && access.role==="installer");
	channel.current();
	try {
		const target=await poolIdentity(control,bounded(channel,material,access));
		const {metadata:meta}=target;
		assert(meta.uid===checkpoint.scope.businessUid && !meta.deletionTimestamp &&
			meta.labels["agent-infra.agora.io/environment"]==="prod" &&
			meta.labels["agent-infra.agora.io/bootstrap-id"]===control.installation);
		channel.current();
		const api=await poolInventory(bounded(channel,material,repository),checkpoint.scope.attempts,checkpoint.proof.review.registry.runners);
		const verified=verifySharedPool({config:control,get(kind,name) {
			assert(kind==="namespace" && name==="agent-infra");
			return target;
		}},api,plan.cleanupSha256,[]);
		exact(verified,checkpoint.proof);
	} catch {throw new Error("PILOT_INITIAL_QUERY_UNCONFIRMED");}
	channel.refresh("verify");
	exact(initialMaterial(),material);
	return "PILOT_SHARED_POOL_SETTLED";
}

function requirePool(channel:InitialChannel,m:Material) {
	const receipt=channel.originals.installer.pool;
	const {observedAt,expires,sourceSha256}=receipt;
	checkPilotWindow(observedAt,expires);
	assert(validDigest(sourceSha256) && observedAt>=m.plan.notBefore && observedAt>=m.checkpoint!.proof.observedAt);
	exact(receipt,{change:m.plan.change,planSha256:commitment(m.plan),scopeSha256:m.plan.cleanupSha256,
		subject:m.control.subjects.installer,comparisonSha256:m.checkpoint!.proof.comparisonSha256,
		installation:m.control.installation,observedAt,expires,sourceSha256});
	channel.restrictUntil(expires);
}

// Two point observations cannot exclude an intervening reversal. The signed
// original must already reserve this exact operation through durable close.
function writeCoverage(channel:InitialChannel,m:Material) {
	const {grant,request,originals}=channel;
	const {hold}=originals.audit;
	const {directory,device,inode,notBefore,expires,change,operator}=m.plan;
	const location={directory,device,inode,host:grant.host,uid:grant.uid};
	const {leaseId,from,through}=hold;
	const exclusive=m.checkpoint!.proof.review.exclusive;
	exact(hold,{sequence:grant.sequence,change,location,action:request.action,slot:request.slot??null,
		owner:operator.username,planSha256:commitment(m.plan),from,through,
		exclusiveSha256:exclusive.sourceSha256,leaseId,release:"after-durable-completion"});
	assert(grant.role==="operator" && typeof leaseId==="string" && uuid.test(leaseId) &&
		Number.isSafeInteger(from) && Number.isSafeInteger(through) && from>=exclusive.notBefore &&
		from<=channel.started && through>=Math.min(expires,m.checkpoint!.validUntil));
	checkPilotWindow(Math.max(notBefore,from),Math.min(expires,through,m.checkpoint!.validUntil,channel.deadline));
}

function prepare(channel:InitialChannel,m:Material) {
	assert(!m.legacy && channel.grant.role==="operator");
	requirePool(channel,m);
	writeCoverage(channel,m);
	const {directory}=m;
	const checkLocal=(written=false)=>{
		const stat=lstatSync(directory);
		assert(stat.isDirectory() && stat.uid===process.getuid?.() && stat.dev===m.plan.device && stat.ino===m.plan.inode &&
			(stat.mode&0o7777)===0o700 && realpathSync(directory)===directory);
		const files=readdirSync(directory);
		assert(files.includes("pilot-initial.json")===written && !files.some(name=>name.startsWith("initial-")));
	};
	checkLocal();
	const ready="PILOT_INITIAL_PROPOSAL_ONLY";
	if(channel.consumer==="client"){
		channel.current();
		const result=spawnSync(process.execPath,[join(import.meta.dirname,"pilot-initial-offline.ts"),m.plan.change],{
			cwd:"/",env:{},stdio:["pipe","pipe","pipe",3],timeout:60000,encoding:"utf8",maxBuffer:2048,
			input:JSON.stringify({started:channel.started,grantSha256:channel.grantSha256}),
		});
		if(result.status===0 && result.stdout===ready+"\n" && result.stderr==="")return ready;
		if(result.status===1 && result.stdout==="" && result.stderr==="PILOT_INITIAL_AUTHORITY_UNAVAILABLE\n")
			throw new Error("PILOT_INITIAL_AUTHORITY_UNAVAILABLE");
		throw new Error("PILOT_INITIAL_PROPOSAL_UNKNOWN");
	}
	const proposal=JSON.stringify(m.proposal);
	const digest=commitment(m.proposal);
	channel.refresh("seal",digest);
	requirePool(channel,m);
	checkLocal();
	writeCoverage(channel,m);
	try {
		initialControl("prepare");
		const file=localSource(join(directory,"pilot-initial.json"));
		assert(file.text===proposal);
		channel.refresh("completed",digest);
		file.requireUnchanged();
		checkLocal(true);
		requirePool(channel,m);
		writeCoverage(channel,m);
		return ready;
	} catch {throw new Error("PILOT_INITIAL_PROPOSAL_UNKNOWN");}
}

export async function dispatchInitial(channel:InitialChannel) {
	const {action,slot}=channel.request;
	if(action==="pool")return pool(channel);
	const m=initialMaterial(action!=="reconcile");
	if(action==="prepare")return prepare(channel,m);
	const {authorization:a,prepared}=channel.originals.audit;
	const {directory,device,inode,host,uid}=a;
	const record=pins(m);
	channel.restrictUntil(record.expires);
	if(action!=="reconcile"){
		requirePool(channel,m);
		const {completedAt,leaseId,sourceSha256}=prepared;
		exact(prepared,{change:m.plan.change,planSha256:commitment(m.plan),proposalSha256:commitment(m.proposal),
			location:{directory,device,inode,host,uid},leaseId,completedAt,sourceSha256});
		assert(uuid.test(leaseId) && validDigest(sourceSha256) && Number.isSafeInteger(completedAt) &&
			completedAt>=m.plan.notBefore && completedAt<m.plan.expires && completedAt<=record.observedAt);
	}
	if(action==="readback"){
		const {access}=channel.originals.audit;
		assert(channel.grant.role!=="operator" && access.role===channel.grant.role &&
			!record.unsettled.length && record.receipts.length===m.proposal.items.length);
		const journalUid=record.receipts[m.fence.length].uid;
		const approvalUid=record.receipts[m.fence.length+1].uid;
		assert(new Set([journalUid,approvalUid,m.control.clusterUid,m.control.namespaceUid]).size===4);
		const config={...m.control,approvalUid,journalUid};
		channel.current();
		try {
			const session=await readInitialRole(config,bounded(channel,m,access),m,record.receipts);
			if(access.role==="installer") {
				assert(session);
				exact(requireCleanCheckpoint(session),m.checkpoint);
			}
		} catch { throw new Error("PILOT_INITIAL_QUERY_UNCONFIRMED"); }
		channel.refresh("verify");
		exact(pins(m),record);
		exact(initialMaterial(),m);
		requirePool(channel,m);
		return "PILOT_INITIAL_ROLE_VERIFIED";
	}
	assert(channel.grant.role==="operator");
	const origin=lstatSync(directory);
	assert(origin.dev===device && origin.ino===inode && origin.uid===uid && realpathSync(directory)===directory);
	if(action==="create")writeCoverage(channel,m);
	channel.current();
	const result=installInitial(action,slot);
	if(action!=="create"){
		channel.refresh("verify");
		exact(pins(m),record);
		exact(initialMaterial(action!=="reconcile"),m);
	}
	return result;
}
