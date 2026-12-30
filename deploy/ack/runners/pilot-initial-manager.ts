import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { arch, platform, userInfo } from "node:os";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { pilotDigest, pilotJson, pilotNamespace } from "../pilot-version.ts";
import { localSource } from "./pilot-registration.ts";
import { privateKubectlPath, privateKubectlSuffix } from "./pilot-initial.ts";
import type { Material } from "./pilot-initial-records.ts";

export const toolFailure="PILOT_INITIAL_TOOL_UNAVAILABLE";
export const denied="PILOT_INITIAL_PERMISSION_DENIED";

// Official dl.k8s.io/release/v1.36.1/bin/darwin/arm64/kubectl.sha256
const privateDigest="9092778abaef3079449da4cd70ded0e4be112480c93efcdeace3155968d1d133";

// Darwin POSIX modes alone do not exclude grants to replace a child or edit
// its ACL. Numeric principals keep names out of the ACL grammar.
function checkAcls(paths:string[]) {
	const result=spawnSync("/bin/ls",["-ldne",...paths],{
		cwd:"/",env:{LC_ALL:"C"},encoding:"utf8",timeout:5000,stdio:["ignore","pipe","pipe"],
	});
	assert(result.status===0 && result.stderr==="" && result.stdout.endsWith("\n"));
	let count=0;
	let pending=false;
	for(const line of result.stdout.slice(0,-1).split("\n")){
		if(/^[d-][rwxstST-]{9}[+@ ]/u.test(line)){
			assert(!pending);
			pending=line[10]==="+";
			count++;
			continue;
		}
		const entry=/^\s*\d+: \S+ (?:inherited )?(deny|allow) ([a-z_,]+)$/u.exec(line);
		assert(count && entry);
		pending=false;
		if(entry[1]==="allow")assert(entry[2]!.split(",").every(right=>
			["read","list","search","execute","readattr","readextattr","readsecurity","synchronize"].includes(right)));
	}
	assert(!pending && count===paths.length);
}

function privateTool(file:string,sha256:string) {
	assert(platform()==="darwin" && arch()==="arm64" && sha256===privateDigest);
	const {uid,homedir}=userInfo();
	assert(uid>0 && uid===process.getuid?.() && uid===process.geteuid?.() && file===homedir+privateKubectlSuffix);
	const paths=[file];
	for(let parent=dirname(file);;parent=dirname(parent)){
		paths.unshift(parent);
		if(parent==="/")break;
	}
	const identity=paths.map(path=>{
		const stat=lstatSync(path);
		assert(stat.uid===(path===homedir || path.startsWith(homedir+"/")?uid:0) && !(stat.mode&0o022));
		if(path===file)assert(stat.isFile() && stat.nlink===1 && (stat.mode&0o7100)===0o100);
		else assert(stat.isDirectory());
		return [stat.dev,stat.ino,stat.mode];
	});
	assert(realpathSync(file)===file);
	checkAcls(paths);
	const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
	try {
		const before=fstatSync(fd);
		assert(isDeepStrictEqual(identity.at(-1),[before.dev,before.ino,before.mode]) && before.nlink===1 && before.uid===uid);
		assert(pilotDigest(readFileSync(fd))===privateDigest);
		const after=lstatSync(file);
		assert(after.dev===before.dev && after.ino===before.ino && after.ctimeMs===before.ctimeMs && realpathSync(file)===file);
		return {file,identity,ctime:before.ctimeMs};
	} finally {closeSync(fd);}
}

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
	const dedicated=!legacy && privateKubectlPath(binary);
	function tool(){
		try {
			if(dedicated)return privateTool(binary,sha256);
			const file=realpathSync(binary);
			const stat=lstatSync(file);
			const brew=binary==="/opt/homebrew/bin/kubectl";
			assert(stat.isFile() && !(stat.mode&0o022) && (stat.uid===0 || (brew && stat.uid===process.getuid?.())) &&
				(file===binary || (brew && file.startsWith("/opt/homebrew/Cellar/kubernetes-cli/"))));
			return {file,identity:[stat.dev,stat.ino,stat.ctimeMs,stat.size]};
		} catch {throw new Error(toolFailure);}
	}
	const pinned=tool();
	if(!dedicated){
		let digest;
		try {digest=pilotDigest(readFileSync(pinned.file));} catch {throw new Error(toolFailure);}
		assert(digest===sha256);
	}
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
		const version=pilotJson(call(["version","--client","-o","json"])).clientVersion;
		if(dedicated)assert(version.gitVersion==="v1.36.1" && version.platform==="darwin/arm64" &&
			version.gitTreeState==="clean" && version.gitCommit==="756939600b9a7180fc2df6550a4585b638875e67");
		else assert(version.gitVersion==="v1.33.4" || version.gitVersion==="v1.36.1");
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
