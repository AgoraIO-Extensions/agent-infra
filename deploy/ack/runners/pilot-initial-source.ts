import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute, normalize } from "node:path";
import { controlRoot, readPilotAuthority } from "../pilot-authority.ts";
import { pilotJson } from "../pilot-version.ts";
import { exact } from "./pilot-initial-auth.ts";
import { commitment, initialPin } from "./pilot-origin.ts";
import { InitialChannel } from "./pilot-initial-channel.ts";
import type { InitialRequest } from "./pilot-initial-run.ts";

const active=new AsyncLocalStorage<{channel:InitialChannel;files:Map<string,string>}>();

export function initialChannel() {
	return active.getStore()?.channel;
}

// A command has exactly one source. Missing originals in a signed response
// must never cause even a probe of the compatibility mount.
export function initialRecord(name:string) {
	const scope=active.getStore();
	if(!scope)return readPilotAuthority(name+".json",controlRoot);
	const text=scope.files.get(name);
	assert(typeof text==="string" && text && Buffer.byteLength(text)<=1048576);
	return pilotJson(text);
}

function originals(channel:InitialChannel) {
	const {custodian,installer,audit}=channel.originals;
	const {grant,request}=channel;
	const {authorization:a,oldPlan,stage,access,repository,assignment,current,receipts,prepared,pending,hold}=audit;
	const readback=request.action==="readback";
	const pool=request.action==="pool";
	const prepare=request.action==="prepare";
	exact(custodian,{history:custodian.history,barred:custodian.barred});
	exact(installer,{cleanup:installer.cleanup,pool:pool?null:installer.pool,
		clean:readback && grant.role==="installer"?installer.clean:null});
	exact(audit,{sequence:grant.sequence,authorization:a,assignment,current,oldPlan,stage,pending,
		access:pool||readback?access:null,repository:pool?repository:null,
		receipts:pool||prepare?null:receipts,prepared:pool||prepare?null:prepared,
		hold:prepare||request.action==="create"?hold:null});
	if(pool || readback) {
		const {ca,token,tokenSha256,notBefore,expires}=access;
		exact(access,{role:grant.role,ca,token,tokenSha256,notBefore,expires});
		if(grant.role==="installer" && readback)assert(typeof installer.clean==="string" && installer.clean);
	}
	if(pool) {
		const {ca,caSha256,token,tokenSha256,subject,repositoryId,permissions,notBefore,expires}=repository;
		exact(repository,{ca,caSha256,token,tokenSha256,subject,repositoryId,permissions,notBefore,expires});
		exact(subject,{id:subject.id,login:subject.login,type:"User"});
	}
	assert(audit.sequence===grant.sequence && a.change===request.change &&
		typeof a.directory==="string" && isAbsolute(a.directory) && normalize(a.directory)===a.directory &&
		typeof a.host==="string" && a.host && Number.isSafeInteger(a.uid) && a.uid>0 &&
		Array.isArray(audit.pending) && (request.action==="reconcile" || !audit.pending.length));
	assert((prepare || pool) ?
		stage==="unstarted" && oldPlan===null : typeof oldPlan==="string" &&
		(stage==="prepared" || (request.action==="reconcile" && stage==="unknown")));
	const history=pilotJson(custodian.history);
	const cleanup=pilotJson(installer.cleanup);
	const initialTip=initialPin(history);
	exact(a.initialTip,initialTip);
	assert(a.inventorySha256===history.origin.inventorySha256);
	const {device,inode,directory,manager,operator,change,runnerUid,notBefore,expires}=a;
	exact(a,{change,operator,control:a.control,manager,runnerUid,directory,device,inode,host:a.host,uid:a.uid,
		notBefore,expires,planSha256:a.planSha256,initialTip,inventorySha256:history.origin.inventorySha256});
	const control={...a.control,initialTip};
	const {installation,clusterUid,namespaceUid,server,caSha256,kubectlSha256}=control;
	exact(grant.target,{installation,clusterUid,namespaceUid,businessUid:cleanup.businessUid,runnerUid,server,caSha256,kubectlSha256});
	if(grant.role==="operator")assert(grant.actor===operator.username && grant.host===a.host && grant.uid===a.uid);
	else assert(grant.actor===control.subjects[grant.role]);
	const plan={version:2,device,inode,manager,control,operator,change,runnerUid,directory,notBefore,expires,
		historySha256:commitment(history),cleanupSha256:commitment(cleanup)};
	const text=oldPlan??JSON.stringify(plan);
	const original=pilotJson(text);
	if(Object.hasOwn(original,"version"))exact(original,plan);
	else {
		assert(request.action==="reconcile");
		const {version:_,device:__,inode:___,manager:____,...legacy}=plan;
		exact(original,legacy);
	}
	assert(commitment(original)===a.planSha256);
	const files=new Map<string,string>([
		["initial",text],["initial-history",custodian.history],["initial-bar",custodian.barred],
		["initial-cleanup",installer.cleanup],["cutover-8217912612",audit.assignment],
		["cutover-current",audit.current],["execution-clean",installer.clean],
	]);
	return files;
}

export async function runInitialCommand(input:InitialRequest,handoff?:{started:number;grantSha256:string}) {
	const channel=new InitialChannel(input,handoff?"offline":"client",handoff?.started);
	try {
		if(handoff)assert(input.action==="prepare" && handoff.grantSha256===channel.grantSha256);
		const files=originals(channel);
		const { dispatchInitial }=await import("./pilot-initial-operation.ts");
		return await active.run({channel,files},()=>dispatchInitial(channel));
	} finally { channel.close(); }
}
