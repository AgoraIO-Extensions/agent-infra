import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { authorityText, withControlFiles } from "../pilot-authority.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotJson } from "../pilot-version.ts";
import { controlRoot, initialClient, runnerNamespace } from "./pilot-control.ts";
import { verifySharedPool } from "./pilot-cutover.ts";
import { marker, rejection } from "./pilot-initial-policy.ts";
import { managerClient, denied, toolFailure } from "./pilot-initial-manager.ts";
import { initialMaterial } from "./pilot-initial.ts";
import { checkPin, names, namespace, originalObject, pins, resources, slot, type Item } from "./pilot-initial-records.ts";
import { commitment } from "./pilot-origin.ts";
import { createOnce, localSource } from "./pilot-registration.ts";
import { initialChannel } from "./pilot-initial-source.ts";

type Api=Parameters<typeof verifySharedPool>[1];

// Only the operator client consumes the explicit ACK configuration. The sole
// writing action addresses one derived slot, once, in order.
type Action="pool"|"inspect"|"verify"|"create"|"reconcile";
export function installInitial(action:Action,requested?:string,api?:Api) {
	return withControlFiles(()=>runInitial(action,requested,api));
}

function runInitial(action:Action,requested?:string,api?:Api) {
	const write=action==="create";
	const material=initialMaterial(action!=="reconcile");
	const {plan,directory,control,proposal}=material;
	assert(!material.legacy || action==="reconcile");
	if(action==="pool"){
		const io=initialClient();
		assert(isDeepStrictEqual(io.config,control));
		assert(io.user.username===control.subjects.installer && isDeepStrictEqual(io.user.groups,control.groups.installer));
		const reader=api??previewArtifactReader({PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/nonexistent"},
			authorityText("github",controlRoot).trim(),directory);
		const verified=verifySharedPool(io,reader,plan.cleanupSha256,[]);
		assert(isDeepStrictEqual(verified,material.checkpoint!.proof) && isDeepStrictEqual(initialMaterial(),material));
		return "PILOT_SHARED_POOL_SETTLED";
	}
	assert(["inspect","verify","create","reconcile"].includes(action) && write===Boolean(requested));
	const io=managerClient(material);
	io.identify();
	const stat=lstatSync(directory);
	assert((material.legacy || (stat.dev===plan.device && stat.ino===plan.inode)) && realpathSync(directory)===directory && stat.isDirectory() && stat.uid===process.getuid?.() &&
		(stat.mode&0o7777)===0o700);
	const source=localSource(join(directory,"pilot-initial.json"));
	assert(source.text===JSON.stringify(proposal));
	const channel=initialChannel();
	const retained=new Map<string,ReturnType<typeof localSource>>();
	const local=(file:string)=>{
		if(!channel)return localSource(file);
		const previous=retained.get(file);
		if(previous){
			previous.requireUnchanged();
			return previous;
		}
		const input=localSource(file);
		retained.set(file,input);
		return input;
	};
	const record=pins(material);
	const list=names(material);
	const path=(item:Item,ext:string)=>join(directory,"initial-"+slot(item)+"."+ext);
	const intent=(item:Item)=>JSON.stringify({change:plan.change,planSha256:commitment(plan),
		...(!material.legacy && {proposalSha256:commitment(proposal)}),slot:slot(item),body:commitment(item)});
	const read=(item:Item)=>{
		const ns=namespace(item);
		const raw=io.call(["get",item.kind.toLowerCase(),item.metadata.name,...(ns?["-n",ns]:[]),
			"--ignore-not-found","-o","json"]);
		return raw?pilotJson(raw):undefined;
	};
	const originals=()=>{
		source.requireUnchanged();
		for(const input of retained.values())input.requireUnchanged();
		const now=lstatSync(directory);
		assert(realpathSync(directory)===directory && now.dev===stat.dev && now.ino===stat.ino && now.mode===stat.mode && now.uid===stat.uid);
		assert(isDeepStrictEqual(record,pins(material)) && isDeepStrictEqual(initialMaterial(action!=="reconcile"),material));
		if(action==="reconcile")return checkPilotWindow(record.observedAt,Math.min(record.expires,channel?.deadline??Infinity));
		// One final clock sample for all three windows. The checkpoint already
		// bounds every source and the exclusive window, including earlier ends.
		const {proof,validUntil}=material.checkpoint!;
		checkPilotWindow(Math.max(plan.notBefore,proof.observedAt,record.observedAt),
			Math.min(plan.expires,validUntil,record.expires,channel?.deadline??Infinity));
	};
	const current=()=>{
		originals();
		for(const [i,proof] of record.receipts.entries()){
			const prior=list[i]!;
			assert(local(path(prior,"intent")).text===intent(prior));
			checkPin(prior,read(prior),proof);
		}
		const runner=io.get("namespace",runnerNamespace).metadata;
		assert(runner.name===runnerNamespace && runner.uid===plan.runnerUid && !runner.deletionTimestamp);
		if(!material.legacy && action!=="reconcile"){
			const {scope}=material.checkpoint!;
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
		assert(i===next && local(sent).text===intent(item));
		if(!proof){
			if(live)originalObject(item,live);
			pending=true;
			continue;
		}
		checkPin(item,live,proof);
		if(lstatSync(reply,{throwIfNoEntry:false}))
			assert(local(reply).text===JSON.stringify({uid:proof.uid,resourceVersion:proof.statusUpdate?.createdResourceVersion??proof.resourceVersion}));
		next++;
	}
	current();
	originals();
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
	const required=()=>{
		io.review("create",resource,undefined,ns,group);
		io.review("get",resource,item.metadata.name,ns,group);
	};
	required();
	const body=JSON.stringify(item);
	const probe=["create","--dry-run=server","-f","-","-o","json"];
	originalObject(item,pilotJson(io.call(probe,body)),"dry");
	if(ns){
		// A generic 403, missing API, or RBAC denial is not proof that the
		// reviewed name/manager fence actually intercepted this request.
		const wrong={...item,metadata:{...item.metadata,annotations:{...Reflect.get(item.metadata,"annotations"),[marker]:"invalid"}}};
		let rejected=false;
		try {io.call(probe,JSON.stringify(wrong));}
		catch(error){
			if(error instanceof Error && error.message===toolFailure)throw error;
			const detail=String((error as {stderr?:unknown}).stderr??"");
			rejected=detail===`The ${resource} "${item.metadata.name}" is invalid: : ValidatingAdmissionPolicy 'pilot-initial-records' with binding 'pilot-initial-records' denied request: ${rejection}\n`;
		}
		assert(rejected);
	}
	const ready=(reserved:boolean)=>{
		io.identify();
		required();
		current();
		assert(!read(item));
		if(reserved)assert(local(path(item,"intent")).text===intent(item));
		channel?.refresh(reserved?"send":"seal",commitment(item));
		assert(!lstatSync(path(item,"created"),{throwIfNoEntry:false}));
		for(const future of list.slice(next+1))for(const ext of ["intent","created"])
			assert(!lstatSync(path(future,ext),{throwIfNoEntry:false}));
		// Last check after the permission and object reads, both before the
		// intent and before transport. A valid but different proof must stop.
		originals();
	};
	ready(false);
	createOnce(path(item,"intent"),intent(item));
	try {
		if(channel)assert(local(path(item,"intent")).text===intent(item));
		ready(true);
		const created=pilotJson(io.call(["create","-f","-","-o","json"],body));
		const receipt=JSON.stringify(originalObject(item,created,"response"));
		createOnce(path(item,"created"),receipt);
		if(channel)assert(local(path(item,"created")).text===receipt);
		// Controller status can arrive later. The independent pin still requires it.
		const observed=read(item);
		const live=originalObject(item,observed,item.kind==="ValidatingAdmissionPolicy" && !observed.status?.observedGeneration?"response":"live");
		assert(live.uid===created.metadata.uid && (item.kind==="ValidatingAdmissionPolicy" ||
			live.resourceVersion===created.metadata.resourceVersion));
		if(channel) {
			channel.refresh("completed",commitment(item));
			originals();
		}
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
		console.error(error instanceof Error && ["PILOT_INITIAL_RESULT_UNKNOWN",toolFailure,denied].includes(error.message) ?
			error.message:"PILOT_INITIAL_UNCONFIRMED");
		process.exitCode=1;
	}
}
