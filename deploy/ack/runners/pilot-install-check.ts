import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotJson } from "../pilot-version.ts";
import { controlRoot, pilotPool, runnerNamespace, type controlClient } from "./pilot-control.ts";
import type { Runtime } from "./pilot-runtime.ts";

type Client=ReturnType<typeof controlClient>;
type Reader={json(path:string):any};
export const limits={runner:{cpu:"2",memory:"4Gi"},listener:{cpu:"250m",memory:"256Mi"},pilot:{cpu:"1",memory:"2Gi"}};
const stages=["controller","registration","capacity"] as const;

function quantity(input:string,resource:string) {
	const match=/^(\d+)(m|Gi|Mi|Ki)?$/u.exec(input);
	assert(match);
	const suffix=match[2]??"";
	const factor: Record<string,number> = resource.endsWith("cpu") ? {"":1000,m:1} :
		resource.endsWith("memory") ? {"":1,Gi:1073741824,Mi:1048576,Ki:1024} : {"":1};
	const value=Number(match[1])*factor[suffix]!;
	assert(Number.isSafeInteger(value) && value>=0);
	return value;
}
export function capacity(quotas:any,available:any,listenerQuotas?:any) {
	const total=(key:"cpu"|"memory")=>Object.values(limits).reduce((sum,item)=>sum+quantity(item[key],key),0);
	const c=quantity(limits.listener.cpu,"cpu"),m=quantity(limits.listener.memory,"memory");
	function quotaFits(quotas:any,cpu:number,memory:number,pods:number) {
	const needed: Record<string,number>={pods,"count/pods":pods,"requests.cpu":cpu,"limits.cpu":cpu,
		"requests.memory":memory,"limits.memory":memory,"count/secrets":1,secrets:1,
		"count/autoscalingrunnersets.actions.github.com":1,"count/ephemeralrunners.actions.github.com":1};
	assert(quotas.kind==="ResourceQuotaList" && Array.isArray(quotas.items) && !quotas.metadata?.continue &&
		!quotas.metadata?.remainingItemCount);
	for(const q of quotas.items) {
		assert(!q.spec.scopes?.length && !q.spec.scopeSelector && q.status?.used && isDeepStrictEqual(q.status.hard,q.spec.hard));
		for(const [key,hard] of Object.entries(q.status.hard)) {
			const resource=key==="cpu"||key==="memory"?"requests."+key:key;
			if(!Object.hasOwn(needed,resource))throw new Error("PILOT_CAPACITY_DIMENSION_UNKNOWN");
			assert(typeof hard==="string" && typeof q.status.used[key]==="string");
			if(quantity(hard,resource)-quantity(q.status.used[key],resource)<needed[resource]!)return false;
		}
	}
	return true;
	}
	if(listenerQuotas) {
		if(!quotaFits(quotas,total("cpu")-c,total("memory")-m,1) || !quotaFits(listenerQuotas,c,m,1))return false;
	} else if(!quotaFits(quotas,total("cpu"),total("memory"),2))return false;
	// A quota ceiling alone says nothing about schedulable simultaneous
	// capacity. Require an independent current inventory for the target lane.
	assert(available && Array.isArray(available.slots) && available.slots.length);
	const slots=available.slots.map((s:any)=>({cpu:quantity(s.cpu,"cpu"),memory:quantity(s.memory,"memory"),
		pods:quantity(s.pods,"pods")}));
	return slots.some((r:any,i:number)=>slots.some((s:any,j:number)=>
		r.cpu>=total("cpu")-c && r.memory>=total("memory")-m && r.pods>=1 && s.cpu>=c && s.memory>=m && s.pods>=1 &&
		(i!==j || (r.cpu>=total("cpu") && r.memory>=total("memory") && r.pods>=2))));
}

export function installationChecks(io:Client,api:Reader,runtime:Pick<Runtime,"runnerUid">) {
	const evidence=readPilotAuthority("arc-evidence.json",controlRoot);
	assert(evidence.clusterUid===io.config.clusterUid && evidence.runnerUid===runtime.runnerUid);
	checkPilotWindow(evidence.observedAt,evidence.expires);
	const checks=[
		()=>{
			const controller=io.get("deployment",evidence.controller.name,"arc-systems");
			assert(controller.kind==="Deployment" && controller.metadata.uid===evidence.controller.uid &&
				controller.metadata.generation===controller.status.observedGeneration && !controller.metadata.deletionTimestamp);
			const managers=controller.spec.template.spec.containers.filter((c:any)=>c.name==="manager");
			assert(managers.length===1 && Number.isSafeInteger(controller.status.availableReplicas));
			const [manager]=managers;
			assert(manager.image===evidence.controller.image && manager.image.includes("@sha256:"));
			const watch=manager.args.filter((x:string)=>x.startsWith("--watch-single-namespace="));
			const env=manager.env?.filter((e:any)=>["WATCH_SINGLE_NAMESPACE","WATCH_NAMESPACE"].includes(e.name))??[];
			const scopes=[...watch.map((x:string)=>x.split("=")[1]),...env.map((e:any)=>e.value)];
			// For a cluster-wide manager also require a live, observed set
			// in this namespace owned by the same installed controller.
			const existing=io.get("autoscalingrunnerset","agent-infra-deploy",runnerNamespace);
			assert(existing.metadata.uid===evidence.controller.observedSetUid && existing.status?.currentRunners!==undefined &&
				existing.metadata.namespace===runnerNamespace && !existing.metadata.deletionTimestamp);
			if(!scopes.length)assert(evidence.controller.watchNamespaces?.includes(runnerNamespace));
			return controller.status.availableReplicas>0 && scopes.every(n=>n===runnerNamespace);
		},
		()=>{
			const install=api.json("installation");
			assert(typeof install.permissions?.administration==="string" && Object.hasOwn(install,"suspended_at"));
			const installed=io.get("autoscalingrunnerset","agent-infra-deploy",runnerNamespace);
			assert(installed.spec.githubConfigSecret===evidence.app.secretName &&
				installed.spec.githubConfigUrl==="https://github.com/AgoraIO-Extensions/agent-infra");
			assert(install.id===evidence.app.installationId && install.app_id===evidence.app.appId &&
				evidence.app.secretName==="arc-github-app" && evidence.app.secretUid && evidence.app.namespace===runnerNamespace &&
				install.account.login==="AgoraIO-Extensions" && evidence.app.repository==="AgoraIO-Extensions/agent-infra");
			const runners=api.json("actions/runners?per_page=100");
			assert(Array.isArray(runners.runners) && runners.total_count===runners.runners.length);
			return !install.suspended_at && install.permissions?.administration==="write" &&
				!runners.runners.some((row:any)=>row.labels.some((label:any)=>label.name===pilotPool));
		},
		()=>capacity(pilotJson(io.call(["get","resourcequotas","-n",runnerNamespace,"-o","json"])),evidence.available,
			pilotJson(io.call(["get","resourcequotas","-n","arc-systems","-o","json"]))),
	];
	for(const [i,check] of checks.entries()){
		let result:boolean;
		try {result=check();} catch {throw new Error("PILOT_"+stages[i]!.toUpperCase()+"_UNKNOWN");}
		if(!result)throw new Error("PILOT_"+stages[i]!.toUpperCase()+"_INSUFFICIENT");
	}
	checkPilotWindow(evidence.observedAt,evidence.expires);
}
