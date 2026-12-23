import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPastExecutions } from "../pilot-history.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { atom, controlRoot, pilotPool, type Control } from "./pilot-control.ts";
import { commitment, validDigest } from "./pilot-origin.ts";

const positive = (n:number) => Number.isSafeInteger(n) && n>0;
const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-pilot.yml";
const oldPool = "agent-infra-deploy";
type Client = {config:Omit<Control,"approvalUid"|"journalUid">;get(resource:string,name:string):any};
type Attempt = {run:string;attempt:string;conclusion?:string;binding?:{namespaceUid:string}};
type Reader = {json(path:string):any};

// Keep the previous deployment lane separate from dedicated authorizations.
// Neither an empty Lease nor the absence of a queued job settles old writes.
export function cutover(control:Client["config"],expected:string) {
	const scope=readPilotAuthority("initial-cleanup.json",controlRoot);
	const {installation,namespaceUid,clusterUid,subjects}=control;
	const {businessUid,workflowId,attempts,through,inventorySha256,previous}=scope;
	checkPastExecutions(previous);
	assert(commitment(scope)===expected && isDeepStrictEqual(scope,{
		installation,namespaceUid,clusterUid,issuer:subjects.installer,businessUid,workflowId,
		attempts,through,inventorySha256,previous,
	}) && atom.test(businessUid) && businessUid!==namespaceUid && businessUid!==clusterUid &&
		positive(workflowId) && positive(through) && through<=Date.now() && validDigest(inventorySha256));
	assert(Array.isArray(attempts) && attempts.length);
	const sequence=new Map<number,number>();
	const jobs=new Set<number>();
	const receipts=new Set<string>();
	let last=0, revision:number|undefined;
	for(const row of attempts) {
		const {run,attempt,job,head,runnerId,started,ended,before,after,conclusion,outcome,settledAt,receiptSha256,access}=row;
		const {registrationSha256,bindingSha256,cleanupSha256}=access;
		assert(isDeepStrictEqual(access,{pool:oldPool,installation,clusterUid,namespaceUid:businessUid,
			registrationSha256,bindingSha256,cleanupSha256,dedicated:"not-issued",inFlight:[],pending:[]}) &&
			[registrationSha256,bindingSha256,cleanupSha256].every(validDigest));
		assert(attempt===(sequence.get(run)??0)+1 && !jobs.has(job) && !receipts.has(receiptSha256));
		sequence.set(run,attempt);
		jobs.add(job);
		receipts.add(receiptSha256);
		assert(isDeepStrictEqual(row,{run,attempt,job,head,runnerId,started,ended,before,after,conclusion,outcome,settledAt,receiptSha256,access}) &&
			[run,attempt,job,runnerId,started,ended,before,after,settledAt].every(positive) && /^[a-f0-9]{40}$/u.test(head) &&
			validDigest(receiptSha256) && started>=last && started<=ended && ended<=settledAt && settledAt<=through &&
			(revision===undefined || before===revision));
		assert((conclusion==="success" && outcome==="deployed" && after>before) ||
			(["failure","cancelled","timed_out"].includes(conclusion) &&
				((outcome==="unchanged" && after===before) || (outcome==="restored" && after>before))));
		last=ended;
		revision=after;
	}
	const proof=readPilotAuthority("cutover-current.json",controlRoot);
	const {observedAt,expires,authorityClosedAt,observedThrough,revisionNow,comparisonSha256}=proof;
	checkPilotWindow(observedAt,expires);
	assert(isDeepStrictEqual(proof,{scopeSha256:expected,clusterUid,businessUid,installation,observedAt,expires,
		authorityClosedAt,observedThrough,revisionNow,comparisonSha256,unsettled:[]}) &&
		validDigest(comparisonSha256) && positive(authorityClosedAt) && positive(observedThrough) &&
		last<=authorityClosedAt && authorityClosedAt<=through && through<=observedThrough && observedThrough<=observedAt &&
		positive(revisionNow));
	return {scope,proof,revision};
}

export function verifySharedPool(io:Client,api:Reader,expected:string,previous:Attempt[],queued?:Attempt) {
	const {scope,proof,revision}=cutover(io.config,expected);
	const {businessUid,workflowId,attempts}=scope;
	assert(isDeepStrictEqual(previous.slice(0,scope.previous.length),scope.previous));
	checkPastExecutions(previous);
	const meta=io.get("namespace","agent-infra").metadata;
	assert(meta.name==="agent-infra" && meta.uid===businessUid && !meta.deletionTimestamp &&
		meta.labels["agent-infra.agora.io/environment"]==="prod" &&
		meta.labels["agent-infra.agora.io/bootstrap-id"]===io.config.installation);
	if(!previous.length)assert(revision===proof.revisionNow);
	if(queued)assert(queued.binding?.namespaceUid===businessUid);
	const file=api.json("actions/workflows/deploy-pilot.yml");
	assert(file.id===workflowId && file.path===workflow);
	const listing=()=>{
		const url="actions/workflows/deploy-pilot.yml/runs?per_page=100";
		const result:[number,number][]=[];
		let total:number|undefined;
		for(let i=1;total===undefined || result.length<total;i++){
			const page=api.json(url+(i===1?"":"&page="+i));
			if(i===1)total=page.total_count;
			assert(total && Number.isSafeInteger(total) && total===page.total_count &&
				total<=attempts.length+previous.length+(queued?1:0) &&
				Array.isArray(page.workflow_runs) && page.workflow_runs.length===Math.min(100,total-result.length));
			for(const row of page.workflow_runs)result.push([row.id,row.run_attempt]);
		}
		return result;
	};
	const before=listing();
	const old=new Map<string,any>(attempts.map((row:any)=>[row.run+"/"+row.attempt,row]));
	const dedicated=new Map(previous.map(row=>[row.run+"/"+row.attempt,row]));
	const current=queued && queued.run+"/"+queued.attempt;
	if(current)assert(!dedicated.has(current) && !old.has(current));
	let matched=false;
	const runs=new Set<number>();
	for(const [id,count] of before){
		assert(positive(id) && positive(count) && !runs.has(id) && count<=old.size+dedicated.size+1);
		runs.add(id);
		for(let i=1;i<=count;i++){
			const key=id+"/"+i;
			if(key===current){ matched=true;continue; }
			const row=old.get(key);
			const earlier=dedicated.get(key);
			assert(Boolean(row)!==Boolean(earlier));
			dedicated.delete(key);
			const path="actions/runs/"+id+"/attempts/"+i;
			const result=api.json(path);
			assert(result.id===id && result.run_attempt===i && result.workflow_id===workflowId &&
				result.repository.full_name===repo && result.head_repository.full_name===repo &&
				result.event==="workflow_dispatch" && result.head_branch==="main" &&
				[workflow,workflow+"@refs/heads/main",workflow+"@main"].includes(result.path) &&
				result.status==="completed" && ["success","failure","cancelled","timed_out"].includes(result.conclusion));
			const page=api.json(path+"/jobs?per_page=100");
			const [job]=page.jobs;
			assert(page.total_count===1 && page.jobs.length===1 && job.name==="deploy" && job.status==="completed" &&
				job.run_id===id && job.run_attempt===i && job.head_sha===result.head_sha &&
				isDeepStrictEqual(job.labels,[earlier?pilotPool:oldPool]));
			if(earlier)assert(earlier.conclusion===result.conclusion && job.conclusion===result.conclusion);
			if(row) {
				assert(row.head===result.head_sha && row.job===job.id && row.runnerId===job.runner_id &&
					row.conclusion===result.conclusion && row.conclusion===job.conclusion &&
					Date.parse(job.started_at)===row.started && Date.parse(job.completed_at)===row.ended);
				old.delete(key);
			}
		}
	}
	assert(!old.size && !dedicated.size && (!current || matched) && isDeepStrictEqual(listing(),before));
	assert(isDeepStrictEqual(cutover(io.config,expected),{scope,proof,revision}));
	return proof;
}
