import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { readPilotAuthority, authorityText } from "../pilot-authority.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { resolvePilotRelease } from "../pilot-release.ts";
import { pilotDigest, pilotJson, pilotKey, pilotSha256 } from "../pilot-version.ts";
import { approvalName, controlClient, controlRoot, installation, journalName, requireTool, uuid } from "./pilot-control.ts";
import { checkedHistory, approvedVersion } from "./pilot-custody.ts";
import { createOnce, localSource } from "./pilot-registration.ts";
import { imageByDigest } from "./scale-set-contract.ts";
import { hash, imagePurpose, platform, program, recipe, sourceId, targetRepository,
	type ImageArtifact, type ImageSource } from "./pilot-image-binding.ts";
import { attachApplication, checkPublicSources, exportPublicTree, physicalDirectory, plainBytes,
	projectedTools, verifyLauncher, type ImageInputs } from "./pilot-image-source.ts";
import { buildArchive, copyByDigest, fileDigest, prepareDependencies, readPublished, registryAuth } from "./pilot-image-oci.ts";

type Action = "check" | "build" | "publish" | "reconcile" | "verify";
type Plan = {
	purpose:typeof imagePurpose; writer:string; source:ImageSource; inputs:ImageInputs;
	controlSha256:string; storeSha256:string; approvalHash:string; writerUid:number; builderUid:number;
	notBefore:number; expires:number; readUntil:number;
};
type Build = {artifact:ImageArtifact; planSha256:string; archiveSha256:string};
type Api = Parameters<typeof resolvePilotRelease>[2];
const sha=(value:unknown)=>typeof value==="string" && pilotSha256.test(value);
const record=(file:string)=>pilotJson(localSource(file).text);

function rootPlan(operation:string,action:Action) {
	assert(typeof operation==="string" && uuid.test(operation));
	const file="pilot-image-"+operation;
	const plan:Plan=readPilotAuthority(file+".json",controlRoot);
	const {source,inputs}=plan;
	const control=installation();
	assert(plan.purpose===imagePurpose && plan.writer===control.subjects.writer && (action==="build"?plan.builderUid:plan.writerUid)===process.getuid?.() && process.getuid!()>0 &&
		source.operation===operation && uuid.test(source.original) && operation!==source.original &&
		control.installation===source.installation && hash(control)===plan.controlSha256);
	assert(sourceId.test(source.workflowSha) && sourceId.test(source.sourceSha) &&
		/^v\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/u.test(source.tag) && source.tag.length<=115);
	pilotKey(source.version);
	targetRepository(inputs.repository);
	assert(imageByDigest.test(inputs.base) && !inputs.base.startsWith(inputs.repository+"@") &&
		[inputs.dockerSha256,inputs.skopeoSha256,inputs.kubectlSha256,inputs.helmSha256,inputs.pnpmSha256,
			source.sha256,source.releaseSha256,plan.approvalHash,plan.storeSha256].every(sha));
	for(const value of [inputs.context,inputs.builder])
		assert(typeof value==="string" && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(value) && value!=="default");
	const dir=physicalDirectory(inputs.directory);
	const stat=lstatSync(dir);
	assert(stat.uid===process.getuid!() && (stat.mode&0o7777)===0o700);
	assert(Number.isSafeInteger(plan.readUntil) && Number.isSafeInteger(plan.expires) &&
		plan.notBefore<plan.expires && plan.expires<=plan.readUntil);
	const current=()=>{
		checkPilotWindow(plan.notBefore,action==="reconcile"?plan.readUntil:plan.expires);
		assert(isDeepStrictEqual(plan,readPilotAuthority(file+".json",controlRoot)) && isDeepStrictEqual(control,installation()));
	};
	current();
	return {plan,file,control,current,dir:join(dir,operation)};
}

// This part runs on the established release side before and after the
// isolated build. Neither GitHub nor the cluster is used by the builder.
function release(plan:Plan,api:Api) {
	const {source}=plan;
	const io=controlClient("writer");
	io.isolation();
	const branch=api.json("branches/main");
	assert(branch.name==="main" && branch.protected===true && sourceId.test(branch.commit.sha));
	assert(["identical","ahead"].includes(api.json("compare/"+source.workflowSha+"..."+branch.commit.sha).status));
	const publication=resolvePilotRelease(source.tag,source.workflowSha,api);
	assert(publication.source.sha===source.sourceSha && hash(publication)===source.releaseSha256);
	const selected=api.json("contents/deploy/ack/pilot-selection.json?ref="+source.sourceSha);
	const expected=JSON.stringify({version:source.version,sha256:source.sha256});
	const bytes=Buffer.from(selected.content,"base64");
	assert(selected.type==="file" && selected.encoding==="base64" && selected.path==="deploy/ack/pilot-selection.json" &&
		selected.size===bytes.length && bytes.toString().replace(/\n$/u,"")===expected);
	const version=approvedVersion(io.read(approvalName),source.original);
	const item=checkedHistory(io.read(journalName)).versions.get(source.version);
	assert(item?.state==="confirmed" && item.operation===source.original && item.uid &&
		hash(version)===plan.approvalHash && version.state==="approved" && version.version===source.version &&
		version.content?.sha256===source.sha256 && version.content.installer===plan.writer);
	checkPilotWindow(version.notBefore,version.expires);
	const scope=version.content.scope;
	if("sourceSha" in scope)assert(scope.sourceSha===source.sourceSha);
}

function expectedImage(plan:Plan,pinned=checkPublicSources(plan.inputs,plan.source)) {
	const {source,inputs}=plan;
	return {purpose:imagePurpose,platform,source,base:inputs.base,programSha256:pinned.programSha256,
		inputsSha256:hash({source,pinned,base:inputs.base,control:plan.controlSha256,
			kubectl:inputs.kubectlSha256,helm:inputs.helmSha256,pnpm:inputs.pnpmSha256,store:plan.storeSha256})} as const;
}

function build(input:ReturnType<typeof rootPlan>) {
	const {dir,plan,control,current}=input;
	const {inputs,source}=plan;
	const pinned=checkPublicSources(inputs,source);
	const store=()=>assert(inputs.store===join(physicalDirectory(inputs.assets),"store.tar") &&
		realpathSync(inputs.store)===inputs.store && fileDigest(inputs.store)===plan.storeSha256);
	store();
	const identity=expectedImage(plan,pinned);
	// An interrupted build directory is not an invitation to rebuild the same operation.
	mkdirSync(dir,{mode:0o700});
	createOnce(join(dir,"build-intent.json"),JSON.stringify({planSha256:hash(plan),identity}));
	const work=mkdtempSync(join(dir,"contexts-"));
	try {
		projectedTools(inputs,control,work);
		for(const [name,commit] of [["pilot-code",source.workflowSha],["pilot-app",source.sourceSha]] as const) {
			current();
			const tree=join(work,name);
			const requireUnchanged=exportPublicTree(inputs.checkout,commit,tree);
			prepareDependencies(inputs,work,tree);
			requireUnchanged();
			if(name==="pilot-app")attachApplication(inputs.checkout,commit,tree);
		}
		store();
		const code=join(work,"pilot-code");
		assert(pilotDigest(plainBytes(join(code,recipe)))===pinned.recipeSha256 &&
			pilotDigest(plainBytes(join(code,program)))===pinned.programSha256);
		const first=buildArchive(inputs,work,identity);
		// Compare two independently produced OCI manifests. The second pass
		// uses the same sealed inputs but no BuildKit layer cache.
		const second=buildArchive(inputs,work,identity,"second");
		assert(isDeepStrictEqual(first.artifact,second.artifact));
		current();
		const archive=join(dir,"delivery.oci.tar");
		renameSync(second.archive,archive);
		const result:Build={artifact:second.artifact,planSha256:hash(plan),archiveSha256:fileDigest(archive)};
		createOnce(join(dir,"built.json"),JSON.stringify(result));
	} finally {rmSync(work,{recursive:true,force:true});}
}

function checkedBuild(input:ReturnType<typeof rootPlan>) {
	const {dir,plan,file}=input;
	const result:Build=record(join(dir,"built.json"));
	const {artifact}=result;
	const {workerImage,configDigest,...identity}=artifact;
	assert(isDeepStrictEqual(identity,expectedImage(plan)));
	const approval=readPilotAuthority(file+".transfer.json",controlRoot);
	assert(approval.operation===plan.source.operation && approval.buildSha256===hash(result) &&
		result.planSha256===hash(plan) && isDeepStrictEqual(artifact.source,plan.source) &&
		imageByDigest.test(workerImage) && workerImage.startsWith(plan.inputs.repository+"@") &&
		/^sha256:[a-f0-9]{64}$/u.test(configDigest) && sha(result.archiveSha256));
	return result;
}

export function runImageAction(action:Action,operation:string) {
	try {
		assert(["check","build","publish","reconcile","verify"].includes(action));
		const input=rootPlan(operation,action);
		const {plan,dir,current}=input;
		if(action==="build") {
			build(input);
			return "PILOT_IMAGE_BUILT";
		}
		const api=action==="reconcile" ? undefined :
			previewArtifactReader({PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/nonexistent"},
				authorityText("github",controlRoot).trim(),plan.inputs.directory);
		if(action==="reconcile") {
			controlClient("writer").isolation();
		} else {
			assert(api);
			release(plan,api);
		}
		current();
		if(action==="check") {
			expectedImage(plan);
			return "PILOT_IMAGE_SOURCE_CONFIRMED";
		}
		const stat=lstatSync(physicalDirectory(dir));
		assert(stat.uid===process.getuid!() && (stat.mode&0o7777)===0o700);
		const result=checkedBuild(input);
		const intent=join(dir,"publish-intent.json");
		if(action==="publish") {
			requireTool("skopeo",plan.inputs.skopeoSha256);
			registryAuth(plan.inputs,"pull");
			registryAuth(plan.inputs,"publish");
			const archive=join(dir,"delivery.oci.tar");
			assert(fileDigest(archive)===result.archiveSha256);
			assert(api);
			release(plan,api);
			current();
			assert(isDeepStrictEqual(checkedBuild(input),result));
			createOnce(intent,JSON.stringify(result));
			try { copyByDigest(plan.inputs,dir,archive,result.artifact); }
			catch { /* The registry might have committed. Only named readback follows. */ }
		}
		assert(isDeepStrictEqual(record(intent),result));
		const work=mkdtempSync(join(dir,"read-"));
		try {readPublished(plan.inputs,work,result.artifact);}
		finally {rmSync(work,{recursive:true,force:true});}
		current();
		assert(isDeepStrictEqual(checkedBuild(input),result));
		if(action==="reconcile")return "PILOT_IMAGE_CONTENT_PRESENT";
		assert(api);
		release(plan,api);
		current();
		const receipt=join(dir,input.file+".verified.json");
		const verified={publisher:plan.writer,artifact:result.artifact,notBefore:plan.notBefore,expires:plan.expires};
		if(!lstatSync(receipt,{throwIfNoEntry:false}))createOnce(receipt,JSON.stringify(verified));
		assert(isDeepStrictEqual(record(receipt),verified));
		return "PILOT_IMAGE_AVAILABLE";
	} catch {
		throw new Error(["publish","verify","reconcile"].includes(action)?"PILOT_IMAGE_UNCONFIRMED":"PILOT_IMAGE_REJECTED");
	}
}

if (import.meta.main) {
	try {
		const [action,operation]=process.argv.slice(2);
		assert(process.argv.length===4 && operation && uuid.test(operation) && action &&
			!process.env.NODE_OPTIONS && !process.env.NODE_PATH && !process.env.LD_PRELOAD && !process.execArgv.length);
		const {plan}=rootPlan(operation,action as Action);
		assert(realpathSync(resolve(import.meta.dirname,"../../.."))===plan.inputs.checkout);
		verifyLauncher(plan.inputs.checkout,plan.source.workflowSha);
		process.umask(0o022);
		console.info(runImageAction(action as Action,operation));
	} catch {
		console.error(["publish","verify","reconcile"].includes(process.argv[2]!)?"PILOT_IMAGE_UNCONFIRMED":"PILOT_IMAGE_REJECTED");
		process.exitCode=1;
	}
}
