import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { pilotDigest, pilotJson, pilotNamespace } from "../pilot-version.ts";
import { localSource } from "./pilot-registration.ts";
import type { Material } from "./pilot-initial-records.ts";

export const toolFailure="PILOT_INITIAL_TOOL_UNAVAILABLE";
export const denied="PILOT_INITIAL_PERMISSION_DENIED";

// Only the management actions use the operator's existing static ACK login.
// Validate the selected context before kubectl can load any plugin or file.
export function managerClient({plan,control,legacy}:Material) {
	const path=process.env.AGENT_INFRA_KUBECONFIG;
	assert(path && !process.env.NODE_OPTIONS && !process.env.NODE_PATH && !process.env.LD_PRELOAD &&
		!process.execArgv.some(value=>/^--(?:experimental-)?(?:loader|import|require|eval|inspect|inspect-brk)(?:=|$)|^-[re]/u.test(value)));
	const source=localSource(path);
	const config=parse(source.text,{maxAliasCount:0,uniqueKeys:true,logLevel:"error"});
	// Reject alternative spellings of kubeconfig fields before Go's case-insensitive decoding.
	const keys=(value:object,allowed:string[])=>assert(Object.keys(value).every(key=>allowed.includes(key)));
	keys(config,["apiVersion","kind","current-context","clusters","users","contexts","preferences","extensions"]);
	const context=config["current-context"];
	assert(config.apiVersion==="v1" && config.kind==="Config" && typeof context==="string" && context &&
		(legacy || context===plan.manager.context));
	const select=(entries:any[],name:string,field:string)=>{
		for(const entry of entries)keys(entry,["name",field]);
		const found=entries.filter(entry=>entry.name===name);
		assert(typeof name==="string" && name && found.length===1);
		return found[0];
	};
	const selected=select(config.contexts,context,"context").context;
	keys(selected,["cluster","user","namespace","extensions"]);
	const target=select(config.clusters,selected.cluster,"cluster").cluster;
	const auth=select(config.users,selected.user,"user").user;
	const ca=target["certificate-authority-data"];
	assert(typeof ca==="string" && pilotDigest(Buffer.from(ca,"base64"))===control.caSha256 &&
		isDeepStrictEqual(target,{server:control.server,"certificate-authority-data":ca}));
	const cert=auth["client-certificate-data"];
	const key=auth["client-key-data"];
	assert((typeof auth.token==="string" && auth.token && isDeepStrictEqual(auth,{token:auth.token})) ||
		(typeof cert==="string" && cert && typeof key==="string" && key &&
			isDeepStrictEqual(auth,{"client-certificate-data":cert,"client-key-data":key})));

	const {binary,sha256}=legacy?{binary:"/usr/local/bin/kubectl",sha256:control.kubectlSha256}:plan.manager;
	function tool(){
		try {
			const file=realpathSync(binary);
			const stat=lstatSync(file);
			const brew=binary==="/opt/homebrew/bin/kubectl";
			assert(stat.isFile() && !(stat.mode&0o022) && (stat.uid===0 || (brew && stat.uid===process.getuid?.())) &&
				(file===binary || (brew && file.startsWith("/opt/homebrew/Cellar/kubernetes-cli/"))));
			return {file,identity:[stat.dev,stat.ino,stat.ctimeMs,stat.size]};
		} catch {throw new Error(toolFailure);}
	}
	const pinned=tool();
	let digest;
	try {digest=pilotDigest(readFileSync(pinned.file));} catch {throw new Error(toolFailure);}
	assert(digest===sha256);
	const call=(args:string[],input?:string)=>{
		assert(isDeepStrictEqual(tool(),pinned) && process.env.AGENT_INFRA_KUBECONFIG===path);
		source.requireUnchanged();
		try {
			return execFileSync(pinned.file,["--kubeconfig",path,"--context",context,"--request-timeout=15s",...args],{
				cwd:"/",env:{HOME:"/nonexistent",KUBECTL_KUBERC:"false"},encoding:"utf8",
				stdio:["pipe","pipe","pipe"],input,timeout:20_000,maxBuffer:4*1024*1024,
			});
		} catch(error){
			if(["ENOENT","EACCES","ENOEXEC"].includes((error as NodeJS.ErrnoException).code??""))throw new Error(toolFailure);
			throw error;
		}
	};
	try {
		const version=pilotJson(call(["version","--client","-o","json"])).clientVersion.gitVersion;
		assert(version==="v1.33.4" || version==="v1.36.1");
	} catch {throw new Error(toolFailure);}
	const get=(kind:string,name:string)=>pilotJson(call(["get",kind,name,"-o","json"]));
	const identify=()=>{
		const identity=pilotJson(call(["auth","whoami","-o","json"]));
		const user=identity.status?.userInfo;
		assert(identity.kind==="SelfSubjectReview" && identity.apiVersion==="authentication.k8s.io/v1");
		assert(user.username===plan.operator.username && isDeepStrictEqual(user.groups,plan.operator.groups));
		for(const [name,uid] of [["kube-system",control.clusterUid],[pilotNamespace,control.namespaceUid]]){
			const meta=get("namespace",name!).metadata;
			assert(meta.name===name && meta.uid===uid && !meta.deletionTimestamp);
		}
	};
	const review=(verb:string,resource:string,name?:string,namespace?:string,group?:string)=>{
		const spec={resourceAttributes:{resource,verb,...(namespace && {namespace}),...(name && {name}),...(group && {group})}};
		const apiVersion="authorization.k8s.io/v1";
		const kind="SelfSubjectAccessReview";
		const result=pilotJson(call(["create","--raw","/apis/"+apiVersion+"/selfsubjectaccessreviews","-f","-"],
			JSON.stringify({apiVersion,kind,spec})));
		assert(result.kind===kind && result.apiVersion===apiVersion && isDeepStrictEqual(result.spec,spec) &&
			!result.status.evaluationError && result.status.conditionalDecision===undefined);
		if(result.status.allowed===false)throw new Error(denied);
		assert(result.status.allowed===true && !result.status.denied);
	};
	return {call,get,review,identify};
}
