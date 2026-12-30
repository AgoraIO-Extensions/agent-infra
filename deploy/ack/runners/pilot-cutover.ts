import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPastExecutions } from "../pilot-history.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { atom, controlRoot, pilotPool, uuid, type Control } from "./pilot-control.ts";
import { commitment, validDigest } from "./pilot-origin.ts";

const positive = (n:number) => Number.isSafeInteger(n) && n>0;
const repo = "AgoraIO-Extensions/agent-infra";
const workflow = ".github/workflows/deploy-pilot.yml";
const oldPool = "agent-infra-deploy";
type Client = {config:Omit<Control,"approvalUid"|"journalUid">;get(resource:string,name:string):any};
type Attempt = {run:string;attempt:string;conclusion?:string;binding?:{namespaceUid:string}};
type Reader = {json(path:string):any};

// #6053, decision 8217912612. Neither a label nor a failure category selects a job.
const decision = 8217912612;
const exceptions = [
	{run:51192937202,attempt:1,job:158116391325,runnerId:6582,step:2,cause:"checkout-failed"},
	{run:51192937202,attempt:2,job:158139876827,runnerId:6583,step:7,cause:"git-failed-subcommand-unknown"},
	{run:51248173800,attempt:1,job:158300770783,runnerId:6589,step:7,cause:"source-timeout"},
] as const;

type OldJob = {
	run:number; attempt:number; job:number; runnerId:number; head:string;
	started:number; ended:number; conclusion:string; receiptSha256:string;
	access:{registrationSha256:string; bindingSha256:string; cleanupSha256?:string; failure?:{runnerName:string;step:number}};
};
const identifier = (v:unknown) => typeof v==="string" && atom.test(v);
const exact = (value:unknown,expected:unknown) => assert(isDeepStrictEqual(value,expected),"PILOT_CUTOVER_MISMATCH");

// The installer holds the scope. The permission owner independently retains the
// original target, registrations and ARC intervals. No path comes from a plan.
function originalAssignments(scope:any,selected:OldJob[],ordinary:OldJob[]) {
	const {installation,clusterUid,namespaceUid,businessUid,issuer,workflowId,inventorySha256,through}=scope;
	const {runnerUid,poolUid,scaleSetId,originalSha256}=scope.review;
	exact(scope.review,{decision,runnerUid,poolUid,scaleSetId,originalSha256});
	assert([businessUid,runnerUid,poolUid].every(identifier) && positive(scaleSetId) &&
		new Set([clusterUid,namespaceUid,businessUid,runnerUid,poolUid]).size===5);
	const target={repository:repo,workflow,workflowId,installation,clusterUid,namespaceUid,businessUid,
		runnerUid,issuer,pool:oldPool,poolUid,scaleSetId};
	const original=readPilotAuthority("cutover-8217912612.json",controlRoot);
	assert(validDigest(originalSha256) && commitment(original)===originalSha256);
	const {registrations,intervals,closure}=original;
	exact(original,{decision,facts:8216452147,target,inventorySha256,through,registrations,intervals,closure});
	assert(Array.isArray(registrations) && Array.isArray(intervals) &&
		registrations.length===exceptions.length && intervals.length===exceptions.length);
	const used=new Set<string>();
	for(const [index,row] of selected.entries()) {
		const {run,job,runnerId,started,ended,receiptSha256,access}=row;
		const {registrationSha256,bindingSha256}=access;
		const {runnerName}=access.failure!;
		exact(registrations[index],{job,runnerId,runnerName,registrationSha256,receiptSha256});
		const {setName,listener,assignments}=intervals[index];
		const {from,until,sourceSha256}=listener;
		assert(Array.isArray(assignments) && assignments.length===1);
		const {assignedAt}=assignments[0];
		// Link the original set owner and listener target to one allocation.
		// A vanished runner or Pod UID is not required to join these records.
		assert(identifier(setName) && [from,until,assignedAt].every(positive) &&
			from<=started && started<until && from<=assignedAt && assignedAt<until && until<=through && assignedAt<=ended &&
			(index===0 || intervals[index-1].listener.until<=from) && validDigest(sourceSha256));
		exact(intervals[index],{setName,ownerUid:poolUid,runnerUid,
			listener:{pool:oldPool,scaleSetId,runnerUid,from,until,gaps:[],sourceSha256},
			assignments:[{run,runnerName,setName,assignedAt,bindingSha256}]});
		for(const digest of [registrationSha256,bindingSha256,receiptSha256]){
			assert(!used.has(digest));
			used.add(digest);
		}
	}
	for(const row of ordinary) {
		assert(!exceptions.some(x=>x.runnerId===row.runnerId) &&
			![row.access.registrationSha256,row.access.bindingSha256,row.access.cleanupSha256!,row.receiptSha256].some(d=>used.has(d)));
	}
	// Coverage is fixed by the original, never inferred from a later timestamp.
	if(!ordinary.length) exact(closure,null);
	else {
		assert(closure && Array.isArray(closure.jobs));
		const {jobs,authorityClosedAt,sourceSha256}=closure;
		const covered=jobs.length===ordinary.length ? ordinary : scope.attempts;
		exact(closure,{jobs:covered.map((r:OldJob)=>r.job),authorityClosedAt,sourceSha256});
		assert(validDigest(sourceSha256) && positive(authorityClosedAt) &&
			covered.at(-1).ended<=authorityClosedAt && authorityClosedAt<=through);
	}
	return {target,closure};
}

// Compare the independent observations themselves, not just a supplied digest.
// Each observation has its own original and lifetime within the exclusive window.
function checkReview(scope:any,proof:any,control:Client["config"],selected:OldJob[],ordinary:OldJob[]) {
	const {target,closure}=originalAssignments(scope,selected,ordinary);
	const {comparisonSha256,...compared}=proof;
	assert(comparisonSha256===commitment(compared));
	const {observedAt,observedThrough,revisionNow,review}=proof;
	assert(review && review.exclusive && review.registry && review.all?.history);
	const {change,planSha256,exclusive,native,registry,all,jobs}=review;
	exact(review,{originalSha256:scope.review.originalSha256,change,planSha256,exclusive,native,registry,all,jobs});
	const {notBefore,expires,sourceSha256}=exclusive;
	exact(exclusive,{notBefore,expires,sourceSha256});
	checkPilotWindow(notBefore,expires);
	assert(typeof change==="string" && uuid.test(change) && validDigest(planSha256) &&
		validDigest(sourceSha256) && notBefore<=observedThrough);
	let validUntil=Math.min(expires,proof.expires);
	function observation(value:any,expected:object) {
		assert(value && typeof value==="object");
		const {observedAt:at,expires:end,sourceSha256:source}=value;
		checkPilotWindow(at,end);
		validUntil=Math.min(validUntil,end);
		assert(observedThrough<=at && at<=observedAt && validDigest(source));
		exact(value,{observedAt:at,expires:end,sourceSha256:source,...expected});
	}
	const rows=scope.attempts.map((row:OldJob)=>{
		const {run,attempt,job,runnerId,head,started,ended,conclusion,access}=row;
		const failure=access.failure;
		return {run,attempt,job,runnerId,head,started,ended,conclusion,
			...(failure && {runnerName:failure.runnerName,step:failure.step})};
	});
	observation(native,{repository:repo,workflow,workflowId:scope.workflowId,rows});
	// Positive list control plus the individual lookups. A 404 alone is insufficient.
	const {runners}=registry;
	assert(Array.isArray(runners) && runners.length);
	const ids=new Set<number>();
	// The full listing cannot contradict a clean aggregate, including any
	// ordinary jobs. Only the three reviewed jobs need the extra name join.
	const oldIds=new Set(rows.map((row:OldJob)=>row.runnerId));
	for(const runner of runners){
		const {id,name}=runner;
		exact(runner,{id,name});
		assert(positive(id) && !ids.has(id) && !oldIds.has(id) && typeof name==="string" && name &&
			!selected.some(r=>r.access.failure!.runnerName===name));
		ids.add(id);
	}
	observation(registry,{repository:repo,totalCount:runners.length,runners});
	const registrySha256=commitment(registry);
	const {inventorySha256}=all.history;
	assert(validDigest(inventorySha256) && inventorySha256!==scope.inventorySha256);
	function checkCurrent(value:any,members:OldJob[]) {
		const {destination,authority,activity,writes,history}=value;
		exact(value,{jobs:members.map(r=>r.job),destination,authority,activity,writes,history});
		observation(destination,{...target,revision:revisionNow});
		observation(authority,{direct:[],groups:[],impersonation:[],tokens:[],workloads:[]});
		observation(activity,{registrySha256,lookups:members.filter(r=>r.access.failure).map(r=>({runnerId:r.runnerId,status:404})),
			registrations:[],assignments:[],executors:[],listeners:[]});
		observation(writes,{queued:[],inFlight:[],late:[],pending:[]});
		observation(history,{inventorySha256,initialTip:control.initialTip,unresolved:[],pending:[]});
	}
	checkCurrent(all,scope.attempts);
	assert(Array.isArray(jobs) && jobs.length===selected.length);
	selected.forEach((row,i)=>checkCurrent(jobs[i],[row]));
	const fields=closure ? {authorityClosedAt:closure.authorityClosedAt,review} : {review};
	return {fields,validUntil};
}

// Keep the previous deployment lane separate from dedicated authorizations.
// Neither an empty Lease nor the absence of a queued job settles old writes.
export function cutover(control:Client["config"],expected:string) {
	const scope=readPilotAuthority("initial-cleanup.json",controlRoot);
	const {installation,namespaceUid,clusterUid,subjects}=control;
	const {businessUid,workflowId,attempts,through,inventorySha256,previous}=scope;
	const reviewed=Object.hasOwn(scope,"review");
	checkPastExecutions(previous);
	assert(commitment(scope)===expected && isDeepStrictEqual(scope,{
		installation,namespaceUid,clusterUid,issuer:subjects.installer,businessUid,workflowId,
		attempts,through,inventorySha256,previous,...(reviewed && {review:scope.review}),
	}) && atom.test(businessUid) && businessUid!==namespaceUid && businessUid!==clusterUid &&
		positive(workflowId) && positive(through) && through<=Date.now() && validDigest(inventorySha256));
	assert(Array.isArray(attempts) && attempts.length);
	const sequence=new Map<number,number>();
	const jobs=new Set<number>();
	const receipts=new Set<string>();
	const selected:OldJob[]=[];
	const ordinary:OldJob[]=[];
	let last=0, revision:number|undefined;
	for(const row of attempts) {
		const {run,attempt,job,head,runnerId,started,ended,before,after,conclusion,outcome,settledAt,receiptSha256,access}=row;
		const {registrationSha256,bindingSha256,cleanupSha256}=access;
		const allowed=reviewed && exceptions.find(item=>item.run===run && item.attempt===attempt);
		if(allowed) {
			assert(access.failure && typeof access.failure==="object");
			const {runnerName}=access.failure;
			assert(allowed===exceptions[selected.length] && job===allowed.job && runnerId===allowed.runnerId &&
				conclusion==="failure" && outcome==="unchanged" && before===after &&
				identifier(runnerName) && !selected.some(r=>r.access.failure!.runnerName===runnerName));
			exact(access.failure,{runnerName,step:allowed.step,cause:allowed.cause,cleanup:"unknown",withdrawal:"unknown"});
			selected.push(row);
		} else {
			assert(validDigest(cleanupSha256));
			ordinary.push(row);
		}
		assert(isDeepStrictEqual(access,{pool:oldPool,installation,clusterUid,namespaceUid:businessUid,
			registrationSha256,bindingSha256,...(allowed?{failure:access.failure}:{cleanupSha256}),
			dedicated:"not-issued",inFlight:[],pending:[]}) && [registrationSha256,bindingSha256].every(validDigest));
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
	if(reviewed)assert(selected.length===exceptions.length && !previous.length);
	const proof=readPilotAuthority("cutover-current.json",controlRoot);
	const {observedAt,expires,authorityClosedAt,observedThrough,revisionNow,comparisonSha256}=proof;
	checkPilotWindow(observedAt,expires);
	assert(validDigest(comparisonSha256) && positive(observedThrough) && positive(revisionNow) &&
		last<=through && through<=observedThrough && observedThrough<=observedAt);
	if(!reviewed)assert(positive(authorityClosedAt) && last<=authorityClosedAt && authorityClosedAt<=through);
	const {fields,validUntil}=reviewed ? checkReview(scope,proof,control,selected,ordinary)
		: {fields:{authorityClosedAt},validUntil:expires};
	exact(proof,{scopeSha256:expected,clusterUid,businessUid,installation,observedAt,expires,
		...fields,observedThrough,revisionNow,comparisonSha256,unsettled:[]});
	checkPilotWindow(observedAt,validUntil);
	return {scope,proof,revision,validUntil};
}

export function verifySharedPool(io:Client,api:Reader,expected:string,previous:Attempt[],queued?:Attempt) {
	const checkpoint=cutover(io.config,expected);
	const {scope,proof,revision}=checkpoint;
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
				const failure=row.access.failure;
				if(failure){
					assert(job.runner_name===failure.runnerName && Array.isArray(job.steps));
					const failed=job.steps.filter((step:any)=>step.conclusion==="failure");
					assert(failed.length===1 && failed[0].number===failure.step &&
						job.steps.filter((step:any)=>step.number===failure.step).length===1);
				}
				old.delete(key);
			}
		}
	}
	assert(!old.size && !dedicated.size && (!current || matched) && isDeepStrictEqual(listing(),before));
	exact(cutover(io.config,expected),checkpoint);
	return proof;
}
