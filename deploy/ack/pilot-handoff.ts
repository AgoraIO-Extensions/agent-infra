import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pilotIdentity } from "./pilot-bootstrap.ts";
import { requirePilotDispatch } from "./pilot-dispatch.ts";
import { pilotDigest, pilotJson } from "./pilot-version.ts";
import { inClusterKubernetesServer, kubernetesRunnerCaFile } from "./github-oidc-credential.ts";

const keys = ["GITHUB_EVENT_NAME","GITHUB_REPOSITORY","GITHUB_REF","GITHUB_REF_PROTECTED","GITHUB_WORKFLOW_REF",
	"GITHUB_WORKFLOW_SHA","GITHUB_JOB","GITHUB_SHA","GITHUB_RUN_ID","GITHUB_RUN_ATTEMPT","PILOT_TAG","PILOT_JOB_ID",
	"PILOT_PUBLICATION_SHA256","ACTIONS_ID_TOKEN_REQUEST_TOKEN","ACTIONS_ID_TOKEN_REQUEST_URL",
	"KUBERNETES_OIDC_AUDIENCE","PRODUCTION_DEPLOY_IDENTITY"];

export function dispatchFrame(env: NodeJS.ProcessEnv,text:string) {
	assert(pilotDigest(text)===env.PILOT_PUBLICATION_SHA256);
	pilotIdentity(env.PRODUCTION_DEPLOY_IDENTITY??"");
	const dispatch=Object.fromEntries(keys.map(key=>[key,env[key]??""]));
	const endpoint=new URL(dispatch.ACTIONS_ID_TOKEN_REQUEST_URL!);
	assert(endpoint.protocol==="https:" && endpoint.hostname.endsWith(".actions.githubusercontent.com") &&
		!endpoint.port && !endpoint.username && !endpoint.password);
	const frame=JSON.stringify({dispatch,text});
	assert(Buffer.byteLength(frame)<=128*1024);
	return frame;
}

// The isolated container is already running the reviewed entry as PID 1.
// There is no command, workspace, certificate or package in the handoff.
export async function receiveDispatch() {
	assert(process.pid===1 && process.argv.length===2 && process.execArgv.length===0);
	let data="";
	for await(const chunk of process.stdin) {
		data+=chunk.toString("utf8");
		assert(Buffer.byteLength(data)<=128*1024);
	}
	const {dispatch,text}=pilotJson(data);
	assert(dispatchFrame(dispatch,text)===data);
	for(const key of Object.keys(process.env))delete process.env[key];
	Object.assign(process.env,dispatch,{HOME:"/tmp",PATH:"/home/runner/externals/node24/bin:/usr/local/bin:/usr/bin:/bin",
		GITHUB_WORKSPACE:"/opt/pilot",RUNNER_TEMP:"/tmp"});
	await requirePilotDispatch();
	writeFileSync("/tmp/pilot-release.json",text,{mode:0o600,flag:"wx"});
}

async function handoff() {
	assert(process.argv.length===2 && process.execArgv.length===0);
	await requirePilotDispatch();
	const env=process.env;
	const name=env.PILOT_RUNNER_POD;
	assert(name && /^agent-infra-pilot-[a-z0-9-]{1,43}$/u.test(name));
	const frame=dispatchFrame(env,readFileSync(join(env.RUNNER_TEMP!,"pilot-release.json"),"utf8"));
	const temp=mkdtempSync(join(env.RUNNER_TEMP!,"pilot-bridge-"));
	try {
		const config=join(temp,"config");
		writeFileSync(config,JSON.stringify({apiVersion:"v1",kind:"Config","current-context":"bridge",
			clusters:[{name:"ack",cluster:{server:inClusterKubernetesServer,"certificate-authority":kubernetesRunnerCaFile}}],
			contexts:[{name:"bridge",context:{cluster:"ack",user:"bridge"}}],
			users:[{name:"bridge",user:{tokenFile:"/run/pilot-bridge/token"}}]}),{flag:"wx",mode:0o600});
		const run=(args:string[],input?:string)=>{
			const result=spawnSync("kubectl",["--kubeconfig",config,"-n","agent-infra-runners",...args],{
				input,timeout:7200000,encoding:"utf8",stdio:["pipe","pipe","pipe"],maxBuffer:131072,
				env:{HOME:temp,PATH:env.PATH,KUBECTL_KUBERC:"false"}});
			assert(result.status===0);
			return result.stdout;
		};
		const pod=()=>pilotJson(run(["get","pod",name,"-o","json"]));
		const deadline=Date.now()+120000;
		while(!existsSync("/run/pilot-bridge/token") && Date.now()<deadline)
			await new Promise(resolve=>setTimeout(resolve,500));
		const original=pod();
		assert(original.metadata.name===name && original.metadata.uid===env.PILOT_RUNNER_UID && !original.metadata.deletionTimestamp);
		run(["attach","-i",name,"-c","pilot"],frame);
		const complete=Date.now()+30000;
		for(;;){
			const end=pod();
			const result=end.status.containerStatuses.filter((row:{name:string})=>row.name==="pilot");
			assert(end.metadata.uid===original.metadata.uid && result.length===1 && result[0].restartCount===0);
			if(result[0].state?.terminated){
				assert(result[0].state.terminated.exitCode===0);
				break;
			}
			assert(Date.now()<complete);
			await new Promise(resolve=>setTimeout(resolve,500));
		}
		console.info("PILOT_DEPLOYMENT_COMPLETED");
	} finally {rmSync(temp,{recursive:true,force:true});}
}
if(import.meta.main) {
	handoff().catch(()=>{console.error("PILOT_HANDOFF_UNCONFIRMED");process.exitCode=1;});
}
