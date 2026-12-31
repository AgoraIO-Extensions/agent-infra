import assert from "node:assert/strict";
import { request } from "node:https";
import { isDeepStrictEqual } from "node:util";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotJson, pilotNamespace } from "../pilot-version.ts";
import { approvalName, controlRecord, isolationChecks, journalName, type Control, type ControlRole } from "./pilot-control.ts";
import { type Material, names, checkPin, collection } from "./pilot-initial-records.ts";
import { checkedSession, sessionName } from "./pilot-session.ts";

type Target = Omit<Control,"approvalUid"|"journalUid">;
type Window = {notBefore:number; expires:number};
type Access = Window & {ca:string; token:string; tokenSha256:string};
export type RoleAccess = Access & {role:Exclude<ControlRole,"observer">};

// Private to the fixed routes below. No redirect handling, agent reuse, client
// config lookup, default CA fallback or requests to URLs from response bodies.
function connection(server:string, digest:string, access:Access) {
	const {ca,token,tokenSha256,notBefore,expires}=access;
	assert(typeof ca==="string" && ca && pilotDigest(ca)===digest && typeof token==="string" &&
		pilotDigest(token)===tokenSha256 && /^[!-~]+\n?$/u.test(token));
	const url=new URL(server);
	assert(server===url.origin && /^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/u.test(server));
	const hostname=url.hostname;
	const github=server==="https://api.github.com";
	const headers={
		authorization:"Bearer "+token.trimEnd(),accept:"application/json","user-agent":"agent-infra-pilot-initial",
		...(github && {"x-github-api-version":"2026-03-10"}),
	};
	return async (path:string,body?:object,expected=body?201:200) => {
		checkPilotWindow(notBefore,expires);
		const raw=body ? Buffer.from(JSON.stringify(body)) : undefined;
		const result=await new Promise<any>((resolve,reject)=>{
			const call=request({
				hostname,port:Number(url.port||443),method:raw?"POST":"GET",path,
				ca,rejectUnauthorized:true,agent:false,signal:AbortSignal.timeout(Math.min(15000,expires-Date.now())),
				headers:{...headers,...(raw && {"content-type":"application/json","content-length":raw.length})},
			},response=>{
				const chunks:Buffer[]=[];
				let bytes=0;
				response.on("error",reject);
				response.on("data",(chunk:Buffer)=>{
					bytes+=chunk.length;
					if(bytes>16*1024*1024)response.destroy(new Error("PILOT_INITIAL_QUERY_UNCONFIRMED"));
					else chunks.push(chunk);
				});
				response.on("end",()=>{
					try {
						assert(response.complete && response.statusCode===expected &&
							/^application\/json(?:;|$)/iu.test(response.headers["content-type"]??""));
						resolve(pilotJson(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))));
					} catch {reject(new Error("PILOT_INITIAL_QUERY_UNCONFIRMED"));}
				});
			});
			call.on("error",reject);
			call.end(raw);
		});
		checkPilotWindow(notBefore,expires);
		return result;
	};
}

async function login(control:Target,access:RoleAccess) {
	const {role}=access;
	assert(["installer","writer","custodian"].includes(role) && control.server!=="https://api.github.com");
	const query=connection(control.server,control.caSha256,access);
	const apiVersion="authentication.k8s.io/v1";
	const kind="SelfSubjectReview";
	const identity=await query("/apis/"+apiVersion+"/selfsubjectreviews",{apiVersion,kind});
	const user=identity.status?.userInfo;
	assert(identity.kind===kind && identity.apiVersion===apiVersion &&
		user?.username===control.subjects[role] && Array.isArray(user.groups) &&
		isDeepStrictEqual(user.groups,control.groups[role]));
	for (const [name,uid] of [["kube-system",control.clusterUid],[pilotNamespace,control.namespaceUid]]) {
		const object=await query("/api/v1/namespaces/"+name);
		const meta=object.metadata;
		assert(object.kind==="Namespace" && object.apiVersion==="v1" && meta.name===name &&
			meta.uid===uid && !meta.deletionTimestamp);
	}
	return query;
}

export async function poolIdentity(control:Target,access:RoleAccess) {
	assert(access.role==="installer");
	const query=await login(control,access);
	const target=await query("/api/v1/namespaces/agent-infra");
	assert(target.kind==="Namespace" && target.apiVersion==="v1" && target.metadata.name==="agent-infra");
	return target;
}

const repository="AgoraIO-Extensions/agent-infra";
const workflow="actions/workflows/deploy-pilot.yml";
type Runner = {id:number; name:string};
type Attempt = {run:number; attempt:number; job:number; runnerId:number; head:string};
export type RepositoryAccess = Access & {
	caSha256:string; subject:{id:number; login:string; type:"User"}; repositoryId:number;
	permissions:Record<string,string>;
};
const positive=(value:number)=>Number.isSafeInteger(value) && value>0;

// The credential-specific grant comes from the independent authority. Neither
// /user nor a repository GET can establish its scope.
export async function poolInventory(access:RepositoryAccess,attempts:Attempt[],runners:Runner[]) {
	const {subject,repositoryId,permissions}=access;
	assert(positive(subject.id) && typeof subject.login==="string" && subject.login && subject.type==="User" &&
		repositoryId===1316991471 && isDeepStrictEqual(permissions,{actions:"read",administration:"read",metadata:"read"}));
	const query=connection("https://api.github.com",access.caSha256,access);
	const path="/repos/"+repository;
	const expected=new Map<number,Attempt[]>();
	for(const row of attempts) {
		const list=expected.get(row.run)??[];
		assert([row.run,row.attempt,row.job,row.runnerId].every(positive) && row.attempt===list.length+1);
		list.push(row);
		expected.set(row.run,list);
	}
	assert(expected.size && runners.length && runners.every(r=>positive(r.id) && typeof r.name==="string" && r.name) &&
		new Set(runners.map(r=>r.id)).size===runners.length);
	const old=new Set(attempts.map(a=>a.runnerId));
	assert(runners.every(r=>!old.has(r.id)));

	async function pass() {
		const responses = new Map<string,any>();
		const read=async (key:string,status=200)=>{
			assert(!responses.has(key));
			const value=await query(path+"/"+key,undefined,status);
			responses.set(key,value);
			return value;
		};
		const user=await query("/user");
		assert(user.id===subject.id && user.login===subject.login && user.type===subject.type);
		responses.set("/user",user);
		const project=await query(path);
		assert(project.id===repositoryId && project.full_name===repository && project.permissions?.pull===true);
		responses.set(path,project);
		const pages=async (prefix:string,field:string,count:number)=>{
			const items:any[]=[];
			const seen=new Set<number>();
			for(let i=1;items.length<count;i++) {
				const page=await read(prefix+"?per_page=100"+(i===1?"":"&page="+i));
				assert(page.total_count===count && Array.isArray(page[field]) && page[field].length===Math.min(100,count-items.length));
				for(const item of page[field]){
					assert(positive(item.id) && !seen.has(item.id));
					seen.add(item.id);
					items.push(item);
				}
			}
			return items;
		};
		const definition=await read(workflow);
		assert(definition.path===".github/workflows/deploy-pilot.yml" && positive(definition.id));
		const list=await pages(workflow+"/runs","workflow_runs",expected.size);
		for (const run of list) {
			const rows=expected.get(run.id);
			assert(rows && rows.length===run.run_attempt);
			const base="actions/runs/"+run.id;
			const latest=await read(base);
			assert(latest.id===run.id && latest.run_attempt===rows.length && latest.head_sha===rows.at(-1)!.head);
			for (const row of rows) {
				const attempt=base+"/attempts/"+row.attempt;
				const result=await read(attempt);
				assert(result.id===row.run && result.run_attempt===row.attempt && result.head_sha===row.head &&
					result.workflow_id===definition.id);
				const [job]=await pages(attempt+"/jobs","jobs",1);
				assert(job.id===row.job && job.runner_id===row.runnerId && Array.isArray(job.steps) && job.steps.length &&
					job.steps.every((step:any)=>positive(step.number)) &&
					new Set(job.steps.map((step:any)=>step.number)).size===job.steps.length);
				const detail=await read("actions/jobs/"+row.job);
				assert(isDeepStrictEqual(detail,job));
			}
		}
		const registered=await pages("actions/runners","runners",runners.length);
		assert(isDeepStrictEqual(registered.map(({id,name})=>({id,name})),runners));
		for (const runner of runners) {
			const detail=await read("actions/runners/"+runner.id);
			assert(detail.id===runner.id && detail.name===runner.name);
		}
		for(const id of old)assert((await read("actions/runners/"+id,404)).message==="Not Found");
		return responses;
	}
	const first=await pass();
	assert(isDeepStrictEqual(first,await pass()));
	// Reuse the original per-attempt, failure-step and scope checks against the
	// two independently collected, identical sets of responses.
	return {json(key:string) { assert(first.has(key)); return first.get(key); }};
}

export async function readInitialRole(config:Control,access:RoleAccess,material:Material,receipts:readonly unknown[]) {
	const query=await login(config,access);
	const apiVersion="authorization.k8s.io/v1";
	const kind="SelfSubjectAccessReview";
	for(const [verb,resource,allowed,name,ns,group,subresource] of isolationChecks(config,access.role)) {
		const spec={resourceAttributes:{resource,verb,...(ns && {namespace:ns}),...(name && {name}),
			...(group && {group}),...(subresource && {subresource})}};
		const reply=await query("/apis/"+apiVersion+"/selfsubjectaccessreviews",{apiVersion,kind,spec});
		const status=reply.status;
		assert(reply.apiVersion===apiVersion && reply.kind===kind && isDeepStrictEqual(reply.spec,spec) &&
			status?.allowed===allowed && (status.evaluationError===undefined || status.evaluationError==="") && status.conditionalDecision===undefined &&
			(status.denied===undefined || status.denied===!allowed));
	}
	const items=names(material);
	assert(items.length===17 && receipts.length===items.length);
	const secret=async (name:string)=>controlRecord(config,name,await query("/api/v1/namespaces/"+pilotNamespace+"/secrets/"+name));
	const approved=await secret(approvalName);
	const witnessed=await secret(journalName);
	assert(isDeepStrictEqual(approved.value,material.approval) && isDeepStrictEqual(witnessed.value,material.history));
	checkPin(material.records[0]!,witnessed.object,receipts[material.fence.length]);
	checkPin(material.records[1]!,approved.object,receipts[material.fence.length+1]);
	let session;
	if(access.role==="installer"){
		const readLease=async()=>checkedSession(config,
			await query("/apis/coordination.k8s.io/v1/namespaces/"+pilotNamespace+"/leases/"+sessionName));
		session=await readLease();
		assert(isDeepStrictEqual(session.value,material.value));
		for(const [i,item] of items.entries()){
			// Only the fixed declarations rendered by initialMaterial, never a path
			// or resource type supplied by the transport or a receipt.
			const path=collection(item)+"/"+item.metadata.name;
			checkPin(item,await query(path),receipts[i]);
		}
		assert(isDeepStrictEqual(session,await readLease()));
	}
	assert(isDeepStrictEqual(approved,await secret(approvalName)) && isDeepStrictEqual(witnessed,await secret(journalName)));
	return session;
}
