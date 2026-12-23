import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { authorityText } from "../pilot-authority.ts";
import { pilotJson } from "../pilot-version.ts";
import { controlRoot, initialClient, runnerNamespace } from "./pilot-control.ts";
import { cutover, verifySharedPool } from "./pilot-cutover.ts";
import { marker, rejection } from "./pilot-initial-policy.ts";
import { initialMaterial } from "./pilot-initial.ts";
import { checkPin, names, namespace, originalObject, pins, slot, type Item } from "./pilot-initial-records.ts";
import { commitment } from "./pilot-origin.ts";
import { createOnce, localSource } from "./pilot-registration.ts";

type Api=Parameters<typeof verifySharedPool>[1];
const resources:Record<string,string>={
	Secret:"secrets",Lease:"leases",ServiceAccount:"serviceaccounts",Role:"roles",RoleBinding:"rolebindings",
	ValidatingAdmissionPolicy:"validatingadmissionpolicies",ValidatingAdmissionPolicyBinding:"validatingadmissionpolicybindings",
};

// No login, registry or deployment inputs are accepted from the caller. The
// only command that writes can address one derived slot, once, in order.
export function installInitial(action:"pool"|"inspect"|"verify"|"create"|"reconcile",requested?:string,api?:Api) {
	const write=action==="create";
	const material=initialMaterial(action!=="reconcile");
	const {plan,directory,control,proposal}=material;
	const io=initialClient();
	assert(isDeepStrictEqual(io.config,control));
	if(action==="pool"){
		assert(io.user.username===control.subjects.installer && isDeepStrictEqual(io.user.groups,control.groups.installer));
		const reader=api??previewArtifactReader({PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/nonexistent"},
			authorityText("github",controlRoot).trim(),directory);
		verifySharedPool(io,reader,plan.cleanupSha256,[]);
		return "PILOT_SHARED_POOL_SETTLED";
	}
	assert(["inspect","verify","create","reconcile"].includes(action) && write===Boolean(requested));
	assert(io.user.username===plan.operator.username && isDeepStrictEqual(io.user.groups,plan.operator.groups));
	const stat=lstatSync(directory);
	assert(realpathSync(directory)===directory && stat.isDirectory() && stat.uid===process.getuid?.() &&
		(stat.mode&0o7777)===0o700);
	const source=localSource(join(directory,"pilot-initial.json"));
	assert(source.text===JSON.stringify(proposal));
	const record=pins(material);
	const list=names(material);
	const path=(item:Item,ext:string)=>join(directory,"initial-"+slot(item)+"."+ext);
	const intent=(item:Item)=>JSON.stringify({change:plan.change,planSha256:commitment(plan),slot:slot(item),body:commitment(item)});
	const read=(item:Item)=>{
		const ns=namespace(item);
		const raw=io.call(["get",item.kind.toLowerCase(),item.metadata.name,...(ns?["-n",ns]:[]),
			"--ignore-not-found","-o","json"]);
		return raw?pilotJson(raw):undefined;
	};
	const current=()=>{
		source.requireUnchanged();
		assert(isDeepStrictEqual(initialMaterial(action!=="reconcile"),material) && isDeepStrictEqual(record,pins(material)));
		for(const [i,proof] of record.receipts.entries())checkPin(list[i]!,read(list[i]!),proof);
		const runner=io.get("namespace",runnerNamespace).metadata;
		assert(runner.name===runnerNamespace && runner.uid===plan.runnerUid && !runner.deletionTimestamp);
		if(write){
			const {scope,proof,revision}=cutover(control,plan.cleanupSha256);
			assert(proof.revisionNow===revision);
			const target=io.get("namespace","agent-infra").metadata;
			assert(target.name==="agent-infra" && target.uid===scope.businessUid && !target.deletionTimestamp &&
				target.labels["agent-infra.agora.io/environment"]==="prod" &&
				target.labels["agent-infra.agora.io/bootstrap-id"]===control.installation);
		}
	};
	current();
	let next=0;
	let pending=false;
	for(const [i,item] of list.entries()) {
		const live=read(item);
		const sent=path(item,"intent");
		const reply=path(item,"created");
		const proof=record.receipts[i];
		const recorded=lstatSync(sent,{throwIfNoEntry:false});
		if(!recorded){
			assert(!live && !proof && !lstatSync(reply,{throwIfNoEntry:false}));
			continue;
		}
		assert(i===next && localSource(sent).text===intent(item));
		if(!proof){
			if(live)originalObject(item,live);
			pending=true;
			continue;
		}
		checkPin(item,live,proof);
		if(lstatSync(reply,{throwIfNoEntry:false}))
			assert(localSource(reply).text===JSON.stringify({uid:proof.uid,resourceVersion:proof.statusUpdate?.createdResourceVersion??proof.resourceVersion}));
		next++;
	}
	current();
	assert(!record.unsettled.length && !pending,"PILOT_INITIAL_RESULT_UNKNOWN");
	if(!write){
		if(next===list.length)return "PILOT_INITIAL_RECORDS_CONFIRMED";
		return (next?"PILOT_INITIAL_PARTIAL_NEXT ":"PILOT_INITIAL_NOT_INSTALLED_NEXT ")+slot(list[next]!);
	}
	const item=list[next];
	assert(item && slot(item)===requested && next===record.receipts.length && record.next===requested);
	const resource=resources[item.kind]!;
	const ns=namespace(item)||undefined;
	const group=item.apiVersion.includes("/")?item.apiVersion.split("/")[0]:undefined;
	io.review("create",resource,true,undefined,ns,group);
	io.review("get",resource,true,item.metadata.name,ns,group);
	for(const verb of ["update","patch","delete"])io.review(verb,resource,false,item.metadata.name,ns,group);
	for(const gate of material.fence)for(const verb of ["update","patch","delete"])
		io.review(verb,resources[gate.kind]!,false,gate.metadata.name,undefined,"admissionregistration.k8s.io");
	for(const verb of ["bind","escalate"])io.review(verb,"clusterroles",false,undefined,undefined,"rbac.authorization.k8s.io");
	const body=JSON.stringify(item);
	const probe=["create","--dry-run=server","-f","-","-o","json"];
	originalObject(item,pilotJson(io.call(probe,body)),"dry");
	if(ns){
		// A generic 403, missing API, or RBAC denial is not proof that the
		// reviewed name/manager fence actually intercepted this request.
		const wrong={...item,metadata:{...item.metadata,annotations:{[marker]:"invalid"}}};
		let rejected=false;
		try {io.call(probe,JSON.stringify(wrong));}
		catch(error){
			const detail=String((error as {stderr?:unknown}).stderr??"");
			rejected=detail.includes("ValidatingAdmissionPolicy 'pilot-initial-records'") && detail.trimEnd().endsWith(rejection);
		}
		assert(rejected);
	} else {
		// Native admission cannot guard its own installation. A collection
		// grant alone is insufficient: the existing management boundary
		// must refuse an otherwise valid non-approved name. Never create it.
		const other=item.metadata.name+"-scope-probe";
		const wrong={...item,metadata:{...item.metadata,name:other}};
		let rejected=false;
		try {io.call(probe,JSON.stringify(wrong));}
		catch(error){
			const detail=String((error as {stderr?:unknown}).stderr??"");
			rejected=detail.includes(other) && /\bforbidden\b/iu.test(detail) && !/timeout|unavailable/iu.test(detail);
		}
		assert(rejected);
	}
	current();
	assert(!read(item));
	createOnce(path(item,"intent"),intent(item));
	try {
		current();
		const created=pilotJson(io.call(["create","-f","-","-o","json"],body));
		const receipt=JSON.stringify(originalObject(item,created,"response"));
		createOnce(path(item,"created"),receipt);
		const live=originalObject(item,read(item));
		assert(live.uid===created.metadata.uid && (item.kind==="ValidatingAdmissionPolicy" ||
			live.resourceVersion===created.metadata.resourceVersion));
		return "PILOT_INITIAL_AWAITING_ORIGINAL";
	} catch {throw new Error("PILOT_INITIAL_RESULT_UNKNOWN");}
}

if(import.meta.main){
	try {
		const [action,requested]=process.argv.slice(2);
		assert((action==="pool" || action==="verify" || action==="inspect" || action==="reconcile" || action==="create") &&
			!process.execArgv.length && process.argv.length===(action==="create"?4:3));
		console.info(installInitial(action,requested));
	} catch(error){
		console.error(error instanceof Error && error.message==="PILOT_INITIAL_RESULT_UNKNOWN" ?
			"PILOT_INITIAL_RESULT_UNKNOWN":"PILOT_INITIAL_UNCONFIRMED");
		process.exitCode=1;
	}
}
