import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pilotDigest, pilotJson } from "../pilot-version.ts";
import { authorityText } from "../pilot-authority.ts";
import { roles, controlRoot, type Control } from "./pilot-control.ts";
import { program, recipe, sourceId, type ImageSource } from "./pilot-image-binding.ts";

export type ImageInputs = {
	base:string; repository:string; context:string; builder:string; checkout:string; assets:string;
	store:string; directory:string; dockerSha256:string; skopeoSha256:string;
	kubectlSha256:string; helmSha256:string; pnpmSha256:string;
};
export const toolNames = ["kubectl","helm","pnpm"] as const;
const tracked = ["apps","packages","deploy","migrations","scripts","package.json","pnpm-workspace.yaml",
	"pnpm-lock.yaml","tsconfig.json","turbo.json",".node-version"];
const selector = "deploy/ack/pilot-selection.json";
const env = { PATH:"/usr/bin:/bin", HOME:"/nonexistent", GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null",
	GIT_ALLOW_PROTOCOL:"", GIT_NO_LAZY_FETCH:"1", GIT_TERMINAL_PROMPT:"0", GIT_GRAFT_FILE:"/dev/null" };

function run(cwd:string, cmd:string, args:string[], input?:Buffer) {
	return execFileSync(cmd,args,{cwd,env,input,stdio:["pipe","pipe","pipe"],timeout:120000,maxBuffer:256*1024*1024});
}
function git(root:string,...args:string[]) {
	return run(root,"/usr/bin/git",["--no-optional-locks","--no-replace-objects","--literal-pathspecs",...args]);
}
export function physicalDirectory(path:string) {
	assert(isAbsolute(path) && !/[,\s\0]/u.test(path) && realpathSync(path)===path && lstatSync(path).isDirectory());
	return path;
}
export function plainBytes(file:string) {
	assert(realpathSync(file)===file && lstatSync(file).isFile());
	return readFileSync(file);
}
function write(file:string,data:Buffer|string,mode=0o644) {
	writeFileSync(file,data,{flag:"wx",mode});
}

export function verifyLauncher(root:string,expected:string) {
	assert(sourceId.test(expected) && git(root,"rev-parse","HEAD").toString().trim()===expected);
	git(root,"diff","--quiet","--no-ext-diff",expected,"--","deploy","packages","package.json","pnpm-lock.yaml");
}

export function checkPublicSources(plan:ImageInputs,source:ImageSource) {
	const root=physicalDirectory(plan.checkout);
	const {workflowSha,sourceSha}=source;
	assert(sourceId.test(workflowSha) && sourceId.test(sourceSha));
	assert(git(root,"rev-parse","--show-toplevel").toString().trim()===root &&
		git(root,"rev-parse","HEAD").toString().trim()===workflowSha);
	const origin=git(root,"config","--local","--no-includes","--null","--get-all","remote.origin.url").toString();
	assert(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)AgoraIO-Extensions\/agent-infra(?:\.git)?\0$/u.test(origin));
	git(root,"merge-base","--is-ancestor",sourceSha,workflowSha);
	const blob=(commit:string,path:string)=>{
		assert(git(root,"ls-tree","-z",commit,"--",path).toString().startsWith("100644 blob "));
		return git(root,"cat-file","blob",commit+":"+path);
	};
	const raw=blob(sourceSha,selector).toString("utf8");
	const selected=pilotJson(raw);
	assert(raw.replace(/\n$/u,"")===JSON.stringify({version:source.version,sha256:source.sha256}) &&
		selected.version===source.version && selected.sha256===source.sha256 &&
		selected.sha256!==pilotDigest("synthetic-image-review"));
	return {programSha256:pilotDigest(blob(workflowSha,program)),recipeSha256:pilotDigest(blob(workflowSha,recipe)),
		codeLock:pilotDigest(blob(workflowSha,"pnpm-lock.yaml")),appLock:pilotDigest(blob(sourceSha,"pnpm-lock.yaml"))};
}

// Export only objects from the exact public commit. No working directory
// copy, auth headers, alternates, remotes, hooks, previous commits or reflogs.
export function exportPublicTree(root:string,sha:string,dest:string) {
	assert(sourceId.test(sha));
	const rows=git(root,"ls-tree","-rz",sha,"--",...tracked).toString("utf8").split("\0").filter(Boolean);
	assert(rows.length>0 && rows.every(row=>/^100(?:644|755) blob [a-f0-9]{40}\t/u.test(row)));
	mkdirSync(dest,{mode:0o755});
	const archive=git(root,"archive","--format=tar",sha,"--",...tracked);
	run(dest,"/usr/bin/tar",["-xf","-"],archive);
	const requireUnchanged=()=>{
		for (const row of rows) {
			const path=row.slice(row.indexOf("\t")+1);
			const file=join(dest,path);
			assert(Boolean(lstatSync(file).mode & 0o111)===row.startsWith("100755"));
			const raw=plainBytes(file);
			// git hash-object is intentionally not run once per file.
			const id=createHash("sha1").update("blob "+raw.length+"\0").update(raw).digest("hex");
			assert(row.slice(12,52)===id);
		}
	};
	requireUnchanged();
	return requireUnchanged;
}


// Attach a shallow, credential-free object database only after the build.
// The actual loader reads the commit and selection blob, not a synthetic HEAD.
export function attachApplication(root:string,sha:string,dest:string) {
	assert(sourceId.test(sha) && !lstatSync(join(dest,".git"),{throwIfNoEntry:false}));
	const tree=git(root,"rev-parse",sha+"^{tree}").toString().trim();
	const entries=git(root,"ls-tree","-rtz",sha).toString().split("\0").filter(Boolean);
	const ids=new Set([sha,tree,...entries.map(row=>row.split("\t",1)[0]!.split(" ")[2]!)]);
	assert([...ids].every(id=>sourceId.test(id)));
	const pack=run(root,"/usr/bin/git",["--no-replace-objects","pack-objects","--stdout","--threads=1",
		"--no-reuse-delta","--no-reuse-object"],Buffer.from([...ids].sort().join("\n")+"\n"));
	git(dest,"init","--quiet","--template=","--object-format=sha1");
	run(dest,"/usr/bin/git",["index-pack","--stdin"],pack);
	write(join(dest,".git/shallow"),sha+"\n");
	writeFileSync(join(dest,".git/HEAD"),sha+"\n",{mode:0o644});
	assert(git(dest,"rev-parse","HEAD").toString().trim()===sha &&
		git(dest,"cat-file","blob",sha+":"+selector).equals(plainBytes(join(dest,selector))));
}

export function projectedTools(plan:ImageInputs,control:Control,work:string) {
	const dir=join(work,"pilot-tools");
	mkdirSync(dir,{mode:0o755});
	for(const tool of toolNames) {
		const name=tool==="pnpm"?"pnpm.tgz":tool;
		const bytes=plainBytes(join(physicalDirectory(plan.assets),name));
		assert(pilotDigest(bytes)===plan[(tool+"Sha256") as "pnpmSha256"|"helmSha256"|"kubectlSha256"]);
		write(join(tool==="pnpm"?work:dir,name),bytes,0o555);
	}
	// Do not copy a client configuration from the publisher into the image.
	const ca=authorityText("ca.crt",controlRoot);
	assert(pilotDigest(ca)===control.caSha256 && !ca.includes("PRIVATE KEY"));
	const {clusterUid,namespaceUid,installation,server,caSha256,approvalUid,journalUid}=control;
	const subjects=Object.fromEntries(roles.map(role=>[role,control.subjects[role]]));
	const groups=Object.fromEntries(roles.map(role=>[role,control.groups[role]]));
	write(join(dir,"control.json"),JSON.stringify({clusterUid,namespaceUid,installation,server,caSha256,
		kubectlSha256:plan.kubectlSha256,approvalUid,journalUid,initialTip:control.initialTip,subjects,groups}));
	write(join(dir,"ca.crt"),ca);
	write(join(dir,"client.json"),JSON.stringify({apiVersion:"v1",kind:"Config","current-context":"control",
		clusters:[{name:"control",cluster:{server,"certificate-authority-data":Buffer.from(ca).toString("base64")}}],
		contexts:[{name:"control",context:{cluster:"control",user:"control"}}],
		users:[{name:"control",user:{tokenFile:"/run/pilot-observation/token"}}]}));
}
