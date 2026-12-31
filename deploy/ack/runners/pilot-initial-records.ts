import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { initialChannel, initialRecord } from "./pilot-initial-source.ts";
import { exact } from "./pilot-initial-auth.ts";
import { pilotJson } from "../pilot-version.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { runnerNamespace, uuid } from "./pilot-control.ts";
import { commitment, validDigest } from "./pilot-origin.ts";
import type { initialMaterial } from "./pilot-initial.ts";

export type Material=ReturnType<typeof initialMaterial>;
export type Item=Material["proposal"]["items"][number];
export type Client={get(kind:string,name:string,namespace?:string):any};
export const namespace=(item:Item)=>"namespace" in item.metadata ? String(item.metadata.namespace) : "";
export const slot=(item:Item)=>item.kind.toLowerCase()+"."+item.metadata.name;
export const names=(m:Material)=>m.proposal.items;
export const resources:Record<string,string>={
	Secret:"secrets",Lease:"leases",ServiceAccount:"serviceaccounts",Role:"roles",RoleBinding:"rolebindings",
	ValidatingAdmissionPolicy:"validatingadmissionpolicies",ValidatingAdmissionPolicyBinding:"validatingadmissionpolicybindings",
};
export function collection(item:Item) {
	const ns=namespace(item);
	const prefix=item.apiVersion==="v1"?"/api/v1":"/apis/"+item.apiVersion;
	return prefix+(ns?"/namespaces/"+ns:"")+"/"+resources[item.kind];
}

export function originalObject(item:Item,object:any,phase:"live"|"response"|"dry"="live") {
	const {metadata:meta}=object;
	const {uid,resourceVersion}=meta;
	assert(object.kind===item.kind && object.apiVersion===item.apiVersion && meta.name===item.metadata.name &&
		(meta.namespace??"")===namespace(item) && (phase==="dry" ||
			(typeof uid==="string" && uid && typeof resourceVersion==="string" && resourceVersion)) &&
		!meta.deletionTimestamp &&
		!meta.ownerReferences?.length && !meta.finalizers?.length && !meta.generateName &&
		isDeepStrictEqual(meta.annotations??{},Reflect.get(item.metadata,"annotations")??{}) &&
		!Object.keys(meta.labels??{}).length);
	// Compare all submitted fields. Reject additional payload fields as well.
	const {metadata:_,status,...body}=object;
	const {metadata:__,...expected}=item;
	assert(isDeepStrictEqual(body,expected));
	if(phase==="live" && item.kind==="ValidatingAdmissionPolicy")assert(meta.generation>0 && status?.observedGeneration===meta.generation &&
		status.typeChecking && !status.typeChecking.expressionWarnings?.length);
	return {uid,resourceVersion};
}

// Only the independent, challenge-verified audit can supply a receipt. A live
// GET or the operator's .created file can corroborate it but cannot create it.
function auditPins(m:Material,audit:any) {
	const {events,next,unsettled,observedAt,expires,planSha256,proposalSha256,change}=audit.receipts;
	exact(audit.receipts,{events,next,unsettled,observedAt,expires,planSha256,proposalSha256,change});
	assert(Array.isArray(events) && events.length<=names(m).length && proposalSha256===commitment(m.proposal));
	exact(unsettled,audit.pending);
	const receipts=events.map((event,i)=>{
		const item=names(m)[i]!;
		const {auditId,createdAt,request,response,requestURI,namespaceUid,statusUpdate}=event;
		exact(event,{auditId,createdAt,request,response,requestURI,namespaceUid,stage:"ResponseComplete",code:201,
			verb:"create",dryRun:false,user:m.plan.operator,change,clusterUid:m.control.clusterUid,...(statusUpdate && {statusUpdate})});
		assert(typeof requestURI==="string" && !requestURI.includes("#") && request===JSON.stringify(item));
		const [path,query,...extra]=requestURI.split("?");
		assert(path===collection(item) && !extra.length);
		const params=new URLSearchParams(query);
		for(const key of params.keys())assert(["fieldManager","fieldValidation","timeout"].includes(key) && params.getAll(key).length===1);
		const {uid,resourceVersion}=originalObject(item,pilotJson(response),"response");
		if(statusUpdate){
			exact(statusUpdate,{createdResourceVersion:resourceVersion,resourceVersion:statusUpdate.resourceVersion,auditSha256:statusUpdate.auditSha256});
			assert(statusUpdate.resourceVersion!==resourceVersion);
		}
		return {auditId,createdAt,uid,resourceVersion:statusUpdate?.resourceVersion??resourceVersion,
			...(!m.legacy && {groups:event.user.groups,dryRun:false,proposalSha256}),
			stage:event.stage,code:event.code,verb:event.verb,change,clusterUid:event.clusterUid,namespaceUid,
			installation:m.control.installation,slot:slot(item),bodySha256:commitment(item),user:event.user.username,
			...(statusUpdate && {statusUpdate:{createdResourceVersion:resourceVersion,auditSha256:statusUpdate.auditSha256}})};
	});
	return {receipts,next,unsettled,observedAt,expires,planSha256,change,...(!m.legacy && {proposalSha256})};
}

export function pins(m:Material) {
	const channel=initialChannel();
	const record=channel?auditPins(m,channel.originals.audit):initialRecord("initial-pins");
	const {receipts,observedAt,expires,next,unsettled}=record;
	checkPilotWindow(observedAt,expires);
	const binding=m.legacy?{}:{proposalSha256:commitment(m.proposal)};
	assert(isDeepStrictEqual(record,{...binding,change:m.plan.change,planSha256:commitment(m.plan),receipts,observedAt,expires,next,unsettled}) &&
		Array.isArray(receipts) && receipts.length<=names(m).length);
	const successor=names(m)[receipts.length];
	assert(Array.isArray(unsettled) && next===(successor && !unsettled.length ? slot(successor) : null));
	const all=receipts;
	assert(new Set(all.map(r=>r.uid)).size===all.length && new Set(all.map(r=>r.auditId)).size===all.length);
	for(const [i,proof] of all.entries()){
		const item=names(m)[i]!;
		const {auditId,uid,resourceVersion,createdAt}=proof;
		// The admission controller may write status after CREATE. Only an
		// independently retained status-only transition can bridge those RVs.
		const change=proof.statusUpdate;
		if(change)assert(item.kind==="ValidatingAdmissionPolicy" &&
			typeof change.createdResourceVersion==="string" && change.createdResourceVersion &&
			change.createdResourceVersion!==resourceVersion && validDigest(change.auditSha256) &&
			isDeepStrictEqual(change,{createdResourceVersion:change.createdResourceVersion,auditSha256:change.auditSha256}));
		assert(uuid.test(auditId) && typeof uid==="string" && uid && typeof resourceVersion==="string" && resourceVersion &&
			Number.isSafeInteger(createdAt) && createdAt<=observedAt && createdAt>=m.plan.notBefore && createdAt<m.plan.expires &&
			(!i || createdAt>=all[i-1].createdAt) &&
			isDeepStrictEqual(proof,{...binding,...(!m.legacy && {groups:m.plan.operator.groups,dryRun:false}),auditId,uid,resourceVersion,createdAt,stage:"ResponseComplete",verb:"create",code:201,
				change:m.plan.change,clusterUid:m.control.clusterUid,installation:m.control.installation,
				namespaceUid:namespace(item)===runnerNamespace ? m.plan.runnerUid : namespace(item)?m.control.namespaceUid:"",
				slot:slot(item),bodySha256:commitment(item),user:m.plan.operator.username,...(change && {statusUpdate:change})}));
	}
	return record;
}

export function checkPin(item:Item,live:any,proof:any) {
	const {uid,resourceVersion}=originalObject(item,live);
	assert(proof.slot===slot(item) && proof.uid===uid && proof.resourceVersion===resourceVersion);
}

export function verifyOriginals(io:Client,m:Material,record:ReturnType<typeof pins>) {
	assert(!record.unsettled.length && record.receipts.length===names(m).length);
	for(const [i,item] of names(m).entries()){
		const live=io.get(item.kind.toLowerCase(),item.metadata.name,namespace(item)||undefined);
		checkPin(item,live,record.receipts[i]);
	}
}
