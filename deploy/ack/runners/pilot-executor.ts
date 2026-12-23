import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { authorityText, readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { verifySharedPool } from "./pilot-cutover.ts";
import { requireCleanCheckpoint } from "./pilot-initial.ts";
import { beforeDispatch, publicationProof } from "./pilot-publication.ts";
import { pilotJob, type resolvePilotRelease } from "../pilot-release.ts";
import { checkPilotBinding, pilotDigest, pilotJson, pilotNamespace } from "../pilot-version.ts";
import { pilotProgram, type PilotGrant } from "../pilot-access.ts";
import { localSource, createOnce } from "./pilot-registration.ts";
import { approvalName, controlClient, controlRoot, journalName, pilotPool, runnerNamespace, uuid } from "./pilot-control.ts";
import { approvedVersion, checkedHistory } from "./pilot-custody.ts";
import { approvedCsr, bridgeRules, csrAccess, exactReader, pilotDeclarations, pilotScaleSet, repository, runnerLineage, verifyRunner, workflow, type Runtime } from "./pilot-runtime.ts";
import { requirePublishedImage } from "./pilot-image-binding.ts";
import { installationChecks } from "./pilot-install-check.ts";
import { session, sessionKey } from "./pilot-session.ts";
import { pilotReaderLease } from "./pilot-reader-access.ts";

type Reader = Parameters<typeof resolvePilotRelease>[2];
type Client = ReturnType<typeof controlClient>;
type Request = {
	operation:string; original:string; run:string; attempt:string; tag:string; runtime:Runtime;
	notBefore:number; expires:number; directory:string; binding: PilotGrant["binding"];
	leaseUid:string; approvalHash:string;
};
const main = "refs/heads/main";
const digest = (value:unknown) => pilotDigest(JSON.stringify(value));

export function publication(request:Request, api:Reader, queued:boolean) {
	const {run,attempt,tag} = request;
	assert(/^[1-9]\d*$/u.test(run) && /^[1-9]\d*$/u.test(attempt));
	const path = "actions/runs/" + run + "/attempts/" + attempt;
	const native = api.json(path);
	assert(native.repository.full_name === repository && native.head_repository.full_name === repository &&
		native.event === "workflow_dispatch" && native.head_branch === "main" && native.path === ".github/workflows/deploy-pilot.yml" &&
		native.display_title === "workflow_dispatch | deploy-pilot | "+tag && String(native.id) === run &&
		String(native.run_attempt) === attempt && /^[a-f0-9]{40}$/u.test(native.head_sha) &&
		(native.status === "in_progress" || (queued && native.status === "queued")));
	const {workflowSha,sourceSha,releaseSha256,selection,original,prefixSha256,mirrorRun,mirrorAttempt,mirrorSha256,tag:publishedTag}=publicationProof(api,true);
	assert(native.head_sha===workflowSha && tag===publishedTag && original===request.original &&
		selection.version===request.binding.version);
	const nativeAttempt = api.json(path + "/jobs?per_page=100");
	const [job] = nativeAttempt.jobs;
	assert(nativeAttempt.total_count===1 && nativeAttempt.jobs.length===1 && job.name==="deploy" &&
		job.head_sha===native.head_sha && String(job.run_id)===run && String(job.run_attempt)===attempt &&
		job.labels?.includes(pilotPool) && Number.isSafeInteger(job.id) && job.id>0);
	if (queued) assert(job.status==="queued" && !job.runner_id);
	else pilotJob({GITHUB_RUN_ID:run,GITHUB_RUN_ATTEMPT:attempt,GITHUB_SHA:native.head_sha},{json:()=>nativeAttempt});
	const execution = {workflowSha,run,attempt,job:String(job.id),tag,sourceSha,releaseSha256};
	return {execution,nativeAttempt,job,selection,prefixSha256,mirror:{mirrorRun,mirrorAttempt,mirrorSha256}};
}

function approved(io:Client,request:Request,release:ReturnType<typeof publication>) {
	checkPilotWindow(request.notBefore,request.expires);
	const history = checkedHistory(io.read(journalName));
	const version = approvedVersion(io.read(approvalName),request.original);
	const binding = checkPilotBinding(request.binding);
	const entry=history.versions.get(version.version);
	assert(version.state==="approved" && version.content && version.version===binding.version &&
		digest(version)===request.approvalHash && entry?.state==="confirmed" && entry.uid &&
		entry.operation===version.operation && binding.installationId===io.config.installation &&
		binding.clusterUid===io.config.clusterUid && version.content.sha256===release.selection.sha256 &&
		version.content.prefixSha256===release.prefixSha256);
	checkPilotWindow(version.notBefore,version.expires);
	const {scope,sha256,scopeSha256,planSha256}=version.content;
	assert(request.notBefore>=version.notBefore && request.expires<=version.expires &&
		("sourceSha" in scope ? scope.sourceSha===release.execution.sourceSha :
			scope.repository===repository && scope.ref===main && scope.version===binding.version));
	const {workflowSha,sourceSha,tag,releaseSha256}=release.execution;
	assert(request.operation!==request.runtime.imageOperation);
	requirePublishedImage(request.runtime,{original:request.original,installation:io.config.installation,
		workflowSha,sourceSha,tag,releaseSha256,...release.mirror,version:binding.version,sha256},io.config);
	const grant:PilotGrant = {purpose:"pilot-read",binding,sha256,scopeSha256,namespaceUid:io.config.namespaceUid,
		operation:version.operation,useOperation:request.operation,notBefore:request.notBefore,expires:request.expires,
		planSha256,execution:release.execution,witness:history.location.tip,program:pilotProgram,createdUid:entry.uid};
	return grant;
}

function compareAndWrite(io:Client, before:ReturnType<typeof session>, value:any) {
	const {lease}=before;
	assert(isDeepStrictEqual(session(io),before));
	const encoded=JSON.stringify(value);
	assert(Buffer.byteLength(encoded)<240000);
	const csrName=value.grant && ["started","connecting","installing-rights","issuing"].includes(value.state) ?
		exactReader(value.grant,io.config.namespaceUid).binding.metadata.name : "";
	const next={...lease,metadata:{...lease.metadata,annotations:{...lease.metadata.annotations,[sessionKey]:encoded,
		"agent-infra.agora.io/pilot-csr":csrName,
		"agent-infra.agora.io/pilot-csr-uid":value.csr?.uid??"",
		"agent-infra.agora.io/pilot-csr-rv":value.csr?.resourceVersion??"",
		"agent-infra.agora.io/pilot-csr-pem":value.csr?.pem??""}},
		spec:{...lease.spec,holderIdentity:value.operation,renewTime:new Date().toISOString().replace("Z","000Z"),leaseDurationSeconds:60}};
	try { io.call(["replace","-f","-","-o","json"],JSON.stringify(next)); } catch { /* read only */ }
	const read=session(io);
	assert(read.lease.metadata.uid===lease.metadata.uid && read.lease.metadata.resourceVersion!==lease.metadata.resourceVersion &&
		isDeepStrictEqual(read.value,value) && isDeepStrictEqual(read.lease.metadata.annotations,next.metadata.annotations));
	return read;
}

function receiptPath(request:Request,stage:string) {
	const dir=request.directory;
	const stat=lstatSync(dir);
	assert(realpathSync(dir)===dir && stat.isDirectory() && stat.uid===process.getuid?.() && (stat.mode&0o7777)===0o700);
	return join(dir,"pilot-"+request.operation+"-"+stage);
}
function recordIntent(request:Request,stage:string,value:unknown) {
	createOnce(receiptPath(request,stage),JSON.stringify({request:digest(request),value}));
}

function scale(io:Client,request:Request) {
	const template=pilotScaleSet(request.runtime,request.operation);
	const actual=io.get("autoscalingrunnerset",pilotPool,runnerNamespace);
	assert(actual.metadata.uid && actual.metadata.resourceVersion && !actual.metadata.deletionTimestamp &&
		actual.metadata.annotations?.["agent-infra.agora.io/pilot-attempt"]===request.operation &&
		actual.metadata.namespace===runnerNamespace && actual.metadata.name===pilotPool && isDeepStrictEqual(actual.spec,template.spec));
	return actual;
}

type Readiness = {runtime:Pick<Runtime,"runnerUid">;leaseUid:string};
function prerequisites(io:Client,request:Readiness,api:Reader,queued?:Request) {
	const original=session(io);
	requireCleanCheckpoint(original);
	const journal = checkedHistory(io.read(journalName));
	assert(digest(readPilotAuthority("initial-cleanup.json",controlRoot))===journal.origin.cutoverSha256);
	if(!original.value.previous.length)assert(original.value.cutoverSha256===journal.origin.cutoverSha256);
	verifySharedPool(io,api,journal.origin.cutoverSha256,original.value.previous,queued);
	assert(original.lease.metadata.uid===request.leaseUid);
	const namespace=io.get("namespace",runnerNamespace).metadata;
	assert(namespace.name===runnerNamespace && namespace.uid===request.runtime.runnerUid && !namespace.deletionTimestamp);
	installationChecks(io,api,request.runtime);
	assert(io.call(["get","autoscalingrunnerset",pilotPool,"-n",runnerNamespace,"--ignore-not-found","-o","json"])==="");
	assert(isDeepStrictEqual(original,session(io)));
	return original;
}

export function readiness(action:"capacity"|"ready",api:Reader) {
	const io=controlClient("installer");
	io.isolation();
	const read=()=>readPilotAuthority(action+".json",controlRoot);
	const request=read();
	assert(["capacity","ready"].includes(action) && !["run","job","attempt","operation"].some(field=>Object.hasOwn(request,field)));
	const original=prerequisites(io,request,api);
	if(action==="ready"){
		const proof=beforeDispatch(io,api);
		const {workflowSha,sourceSha,tag,original:creation,selection,releaseSha256,mirrorRun,mirrorAttempt,mirrorSha256}=proof;
		requirePublishedImage(request.runtime,{original:creation,installation:io.config.installation,
			workflowSha,sourceSha,tag,releaseSha256,mirrorRun,mirrorAttempt,mirrorSha256,...selection},io.config);
	}
	assert(isDeepStrictEqual(request,read()) && isDeepStrictEqual(original,session(io)));
	requireCleanCheckpoint(original);
}

function begin(io:Client,request:Request,api:Reader,action:string) {
	const original=prerequisites(io,request,api,request);
	const {value}=original;
	assert(request.operation!==value.operation && value.previous.every((item:any)=>item.operation!==request.operation &&
		(item.run!==request.run || item.attempt!==request.attempt)));
	const native=publication(request,api,true);
	const grant=approved(io,request,native);
	const declaration=pilotScaleSet(request.runtime,request.operation);
	requireCleanCheckpoint(original);
	if(action==="inspect")return;
	const dry=pilotJson(io.call(["create","--dry-run=server","-f","-","-o","json"],JSON.stringify(declaration)));
	assert(isDeepStrictEqual(dry.spec,declaration.spec) && dry.metadata.name===pilotPool);
	if(action==="check")return;
	recordIntent(request,"start",{lease:original.lease.metadata.resourceVersion,grant,template:digest(declaration)});
	const starting=compareAndWrite(io,original,{installation:io.config.installation,issuer:io.config.subjects.installer,
		operation:request.operation,leaseUid:request.leaseUid,state:"starting",grant,previous:value.previous});
	assert(isDeepStrictEqual(approved(io,request,publication(request,api,true)),grant));
	const created=pilotJson(io.call(["create","-f","-","-o","json"],JSON.stringify(declaration)));
	assert(created.metadata.uid && created.metadata.resourceVersion && created.metadata.name===pilotPool &&
		created.metadata.namespace===runnerNamespace && created.metadata.annotations?.["agent-infra.agora.io/pilot-attempt"]===request.operation &&
		isDeepStrictEqual(created.spec,declaration.spec));
	recordIntent(request,"scale-created",{uid:created.metadata.uid,resourceVersion:created.metadata.resourceVersion});
	assert(scale(io,request).metadata.uid===created.metadata.uid);
	compareAndWrite(io,starting,{...starting.value,state:"started",scaleUid:created.metadata.uid});
}

// The installer obtains native attempts itself. No job-supplied success flag,
// runner name, PID or local checkout can replace this comparison.
export function verifyUnit(io:Client,request:Request,native:ReturnType<typeof publication>,scaleUid:string) {
	const job=native.job;
	const set=scale(io,request);
	assert(set.metadata.uid===scaleUid && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(job.runner_name));
	const pod=io.get("pod",job.runner_name,runnerNamespace);
	const runner=io.get("ephemeralrunner",job.runner_name,runnerNamespace);
	const parent=runner.metadata.ownerReferences[0].name;
	assert(/^[a-z0-9][a-z0-9-]{0,62}$/u.test(parent));
	const ephemeral=io.get("ephemeralrunnerset",parent,runnerNamespace);
	const instance=verifyRunner(pilotScaleSet(request.runtime,request.operation),set,ephemeral,runner,pod,job);
	const probe=pilotJson(io.call(["exec",job.runner_name,"-n",runnerNamespace,"-c","pilot","--",
		"/home/runner/externals/node24/bin/node","/opt/pilot/pilot-process.ts"]));
	assert(probe.program===pilotProgram && probe.programSha256===request.runtime.programSha256 &&
		Number.isSafeInteger(probe.pid) && probe.pid===1 && probe.readerGid===request.runtime.observerGid &&
		typeof probe.processId==="string" && probe.processId && isDeepStrictEqual(probe.materialReaders,[probe.processId]) &&
		isDeepStrictEqual(probe.sharedMounts,[]) && isDeepStrictEqual(io.get("pod",job.runner_name,runnerNamespace).metadata.uid,instance.podUid));
	return {instance,probe};
}

export function pilotExecutor(action:string,request:Request,api:Reader) {
	assert(uuid.test(request.operation) && uuid.test(request.original) && request.original!==request.operation);
	const io=controlClient("installer");
	io.isolation();
	if(["inspect","check","start"].includes(action)) return begin(io,request,api,action);
	const before=session(io);
	const {value}=before;
	assert(before.lease.metadata.uid===request.leaseUid && value.operation===request.operation);
	if (action==="reconcile" && value.state==="clean") {
		requireCleanCheckpoint(before);
		assert(pilotJson(localSource(receiptPath(request,"start")).text).request===digest(request));
		assert(value.previous.at(-1)?.operation===request.operation && value.previous.at(-1)?.run===request.run &&
			value.previous.at(-1)?.attempt===request.attempt);
		return;
	}
	assert(
		value.grant.operation===request.original && value.grant.execution.run===request.run &&
		value.grant.execution.attempt===request.attempt);
	const path=receiptPath(request,"start");
	const start=pilotJson(localSource(path).text);
	assert(start.request===digest(request) && isDeepStrictEqual(start.value.grant,value.grant) &&
		start.value.template===digest(pilotScaleSet(request.runtime,request.operation)));
	if(action==="abort" || (action==="reconcile" && ["starting","started","aborting"].includes(value.state)))
		return unissued(io,request,before,api,action==="reconcile");
	if(action==="reconcile") {
		const observed=scale(io,request);
		assert(value.scaleUid && observed.metadata.uid===value.scaleUid);
		if(value.state==="issuing" || value.state==="active") {
			const {binding}=exactReader(value.grant,io.config.namespaceUid);
			const result=io.get("rolebinding",binding.metadata.name,pilotNamespace);
			assert(result.metadata.uid===value.receipt?.uid && result.metadata.resourceVersion===value.receipt?.resourceVersion &&
				isDeepStrictEqual(result.subjects,binding.subjects) && isDeepStrictEqual(result.roleRef,binding.roleRef));
		}
		if(value.state==="connecting")io.get("secret","pilot-bridge-"+request.operation,runnerNamespace);
		if(value.state==="installing-rights") {
			const rules=[...bridgeRules("pilot-bridge-"+request.operation,value.instance.runnerName),...csrAccess(value.grant,io.config)];
			const intent=pilotJson(localSource(receiptPath(request,"install-rights")).text);
			assert(isDeepStrictEqual(intent,{request:digest(request),value:digest(rules)}));
			// Read every original name even for an incomplete installation.
			// An observed object cannot supply a missing CREATE receipt.
			for(const [i,rule] of rules.entries()) {
				if(rule.kind.startsWith("ValidatingAdmission"))continue;
				const ns="namespace" in rule.metadata && typeof rule.metadata.namespace==="string" ? ["-n",rule.metadata.namespace] : [];
				const raw=io.call(["get",rule.kind.toLowerCase(),rule.metadata.name,...ns,"--ignore-not-found","-o","json"]);
				const path=receiptPath(request,"right-"+i);
				if(!lstatSync(path,{throwIfNoEntry:false}))continue;
				const {uid,resourceVersion}=pilotJson(raw).metadata;
				assert(isDeepStrictEqual(pilotJson(localSource(path).text),{request:digest(request),value:{uid,resourceVersion}}));
			}
		}
		throw new Error("PILOT_EXECUTOR_UNSETTLED");
	}
	if(action==="finish"){assert(value.state==="active");return finish(io,request,before,api);}
	if(["bridge","permissions","install-rights"].includes(action))return connect(io,request,before,api,action);
	if(action==="withdraw")return withdraw(io,request,before);
	if(action==="monitor")return monitor(io,request,before,api);
	assert(action==="issue" && value.state==="started" && value.bridge);
	const native=publication(request,api,false);
	const grant=approved(io,request,native);
	assert(isDeepStrictEqual(grant,value.grant));
	const {instance,probe}=verifyUnit(io,request,native,value.scaleUid);
	assert(isDeepStrictEqual(instance,value.instance));
	assert(instance.podUid===value.bridge.podUid && instance.runnerName===value.bridge.pod);
	assert(isDeepStrictEqual(probe.credentialReaders,[probe.processId]));
	const {binding,role}=exactReader(grant,io.config.namespaceUid);
	verifyRules(io,csrAccess(grant,io.config));
	const name=binding.metadata.name;
	const csr=io.get("certificatesigningrequest",name);
	const approval=approvedCsr(csr,grant,probe.csr,io.config.subjects.observer);
	const other="pilot-read-"+"0".repeat(32);
	for(const [resource,subresource] of [["certificatesigningrequests","approval"]]) {
		io.review("update",resource!,true,name,undefined,"certificates.k8s.io",subresource);
		io.review("update",resource!,false,other,undefined,"certificates.k8s.io",subresource);
	}
	assert(isDeepStrictEqual(io.get("role",name,pilotNamespace).rules,role.rules));
	recordIntent(request,"issue",{csr:probe.csr,podUid:instance.podUid,scaleUid:value.scaleUid});
	const issuing=compareAndWrite(io,before,{...value,state:"issuing",instance,csr:{
		uid:csr.metadata.uid,resourceVersion:csr.metadata.resourceVersion,pem:Buffer.from(csr.spec.request,"base64").toString("utf8"),
	}});
	assert(isDeepStrictEqual(approved(io,request,publication(request,api,false)),grant));
	assert(isDeepStrictEqual(verifyUnit(io,request,native,value.scaleUid),{instance,probe}));
	assert(isDeepStrictEqual(session(io),issuing) && isDeepStrictEqual(io.get("certificatesigningrequest",name),csr));
	io.call(["replace","--raw","/apis/certificates.k8s.io/v1/certificatesigningrequests/"+name+"/approval","-f","-"],JSON.stringify(approval));
	assert(isDeepStrictEqual(approved(io,request,publication(request,api,false)),grant));
	const actual=pilotJson(io.call(["create","-f","-","-o","json"],JSON.stringify(binding)));
	const receipt={uid:actual.metadata.uid,resourceVersion:actual.metadata.resourceVersion,
		marker:Object.values(binding.metadata.annotations)[0],owner:io.config.subjects.installer};
	assert(receipt.uid && receipt.resourceVersion && isDeepStrictEqual(actual.subjects,binding.subjects) &&
		isDeepStrictEqual(actual.roleRef,binding.roleRef) && isDeepStrictEqual(actual.metadata.annotations,binding.metadata.annotations));
	const unit={mode:"dedicated-temporary",...instance,processId:probe.processId,pid:probe.pid,program:pilotProgram,
		programSha256:request.runtime.programSha256,leaseUid:receipt.uid};
	compareAndWrite(io,issuing,{...value,instance,state:"active",usage:"claimed",repository,workflow,
		approved:unit,observed:{unit,state:"running",sharedMounts:[],materialReaders:probe.materialReaders,
			credentialReaders:probe.credentialReaders,leaseState:"unclaimed"},nativeAttempt:native.nativeAttempt,receipt});
}

async function withdraw(io:Client,request:Request,before:ReturnType<typeof session>,received=false) {
	const {value}=before;
	assert(value.state==="active" && value.usage==="claimed");
	const bridge={kubectl:async(args:string[],input?:string)=>({status:0,stdout:io.call(args,input)})};
	const path=receiptPath(request,"withdraw");
	const retry=lstatSync(path,{throwIfNoEntry:false});
	if(!retry)recordIntent(request,"withdraw",value.receipt);
	else assert(isDeepStrictEqual(pilotJson(localSource(path).text),{request:digest(request),value:value.receipt}));
	await pilotReaderLease(retry?"reconcile":"withdraw",value.grant,value.receipt,request.directory,bridge);
	compareAndWrite(io,before,{...value,usage:"withdrawn",observed:{...value.observed,state:received?"running":"revoked",credentialReaders:[],leaseState:"withdrawn"}});
}

// A terminal native attempt and a witnessed scale-set creation are required.
// A locally prepared declaration, a missing object, or an in-flight approval
// cannot establish that the reader was never issued.
function noReader(io:Client,grant:PilotGrant) {
	const {binding,role}=exactReader(grant,io.config.namespaceUid);
	assert(io.call(["get","rolebinding",binding.metadata.name,"-n",pilotNamespace,
		"--ignore-not-found","-o","json"])==="");
	const spec={user:binding.subjects[0]!.name,groups:["system:authenticated"],resourceAttributes:{
		namespace:pilotNamespace,resource:"secrets",verb:"get",name:role.rules[0]!.resourceNames[0],
	}};
	const apiVersion="authorization.k8s.io/v1";
	const kind="SubjectAccessReview";
	const review=pilotJson(io.call(["create","--raw","/apis/"+apiVersion+"/subjectaccessreviews","-f","-"],
		JSON.stringify({apiVersion,kind,spec})));
	assert(review.apiVersion===apiVersion && review.kind===kind && isDeepStrictEqual(review.spec,spec) &&
		review.status?.allowed===false && !review.status.evaluationError && review.status.conditionalDecision===undefined);
}

function terminal(io:Client,request:Request,value:any,api:Reader) {
	const {run,attempt,tag}=request;
	const path="actions/runs/"+run+"/attempts/"+attempt;
	const result=api.json(path);
	const listing=api.json(path+"/jobs?per_page=100");
	const [job]=listing.jobs;
	assert(result.repository.full_name===repository && result.head_repository.full_name===repository &&
		result.event==="workflow_dispatch" && result.head_branch==="main" && result.path===".github/workflows/deploy-pilot.yml" &&
		result.display_title==="workflow_dispatch | deploy-pilot | "+tag && String(result.id)===run &&
		String(result.run_attempt)===attempt && result.head_sha===value.grant.execution.workflowSha &&
		result.status==="completed" && ["success","failure","cancelled","timed_out"].includes(result.conclusion) &&
		listing.total_count===1 && listing.jobs.length===1 && job.name==="deploy" && job.labels.includes(pilotPool) &&
		job.status==="completed" && job.conclusion && String(job.id)===value.grant.execution.job &&
		String(job.run_id)===run && String(job.run_attempt)===attempt && job.head_sha===result.head_sha);
	noReader(io,value.grant);
	return {job,conclusion:result.conclusion};
}

// A lost CREATE cannot be inferred from the object currently under that
// name. With no original response, require an independent, successful API
// audit projection pinned to the original operation and template.
function scaleCreation(io:Client,request:Request) {
	const file=receiptPath(request,"scale-created");
	if(lstatSync(file,{throwIfNoEntry:false})) {
		const receipt=pilotJson(localSource(file).text);
		assert(receipt.request===digest(request) && receipt.value.uid && receipt.value.resourceVersion);
		return {scaleUid:receipt.value.uid,creation:digest(receipt)};
	}
	const audit=readPilotAuthority(request.operation+".scale.json",controlRoot);
	const {auditId,uid,resourceVersion,createdAt}=audit;
	assert(uuid.test(auditId) && typeof uid==="string" && uid && typeof resourceVersion==="string" && resourceVersion &&
		Number.isSafeInteger(createdAt) && createdAt>=request.notBefore && createdAt<request.expires && createdAt<=Date.now() &&
		isDeepStrictEqual(audit,{
			auditId,uid,resourceVersion,createdAt,stage:"ResponseComplete",verb:"create",code:201,
			user:io.config.subjects.installer,clusterUid:io.config.clusterUid,namespaceUid:request.runtime.runnerUid,
			namespace:runnerNamespace,resource:"autoscalingrunnersets",name:pilotPool,operation:request.operation,
			templateSha256:digest(pilotScaleSet(request.runtime,request.operation)),
		}));
	return {scaleUid:uid,creation:digest(audit)};
}

function unissued(io:Client,request:Request,before:ReturnType<typeof session>,api:Reader,readOnly:boolean) {
	const {value}=before;
	assert(["starting","started","aborting"].includes(value.state) && !value.receipt && !value.approved && !value.usage &&
		!value.csr && !lstatSync(receiptPath(request,"issue"),{throwIfNoEntry:false}));
	const current=value.state==="aborting"?undefined:scale(io,request);
	const proof=scaleCreation(io,request);
	if(current)assert(current.metadata.uid===proof.scaleUid);
	const {job,conclusion}=terminal(io,request,value,api);
	assert(conclusion!=="success" && /^[a-z0-9][a-z0-9-]{0,62}$/u.test(job.runner_name) &&
		Number.isSafeInteger(job.runner_id) && job.runner_id>0);
	if(value.state==="starting") assert(!value.scaleUid && !value.rights && !value.instance && !value.bridge);
	else assert(proof.scaleUid===value.scaleUid);
	if(value.state==="aborting"){
		assert(value.instance.runnerName===job.runner_name && value.instance.runnerId===job.runner_id &&
			value.conclusion===conclusion && value.creation===proof.creation);
		if(readOnly) {
			const pending=io.call(["get","autoscalingrunnerset",pilotPool,"-n",runnerNamespace,"--ignore-not-found","-o","json"]);
			if(pending)assert(pilotJson(pending).metadata.uid===value.scaleUid);
			return "PILOT_EXECUTOR_CLEANUP_PENDING";
		}
		return finish(io,request,before,api);
	}
	assert(current);
	let instance=value.instance;
	const pod=io.call(["get","pod",job.runner_name,"-n",runnerNamespace,"--ignore-not-found","-o","json"]);
	const runner=io.call(["get","ephemeralrunner",job.runner_name,"-n",runnerNamespace,"--ignore-not-found","-o","json"]);
	if(pod || runner) {
		const actual=pilotJson(runner);
		const parent=actual.metadata.ownerReferences[0].name;
		assert(/^[a-z0-9][a-z0-9-]{0,62}$/u.test(parent));
		const set=io.get("ephemeralrunnerset",parent,runnerNamespace);
		// Do not require a live process for teardown. Only the original ARC
		// ownership chain and Pod identity can establish the removal target.
		const observed=runnerLineage(pilotScaleSet(request.runtime,request.operation),current,set,actual,pilotJson(pod),job);
		assert(!instance || (instance.podUid===observed.podUid && instance.runnerId===observed.runnerId &&
			instance.runnerName===observed.runnerName));
		instance=observed;
	}
	assert(instance?.podUid && instance.runnerName===job.runner_name && instance.runnerId===job.runner_id);
	const key="pilot-bridge-"+request.operation;
	const rights=[...bridgeRules(key,job.runner_name),...csrAccess(value.grant,io.config)];
	if(value.rights) assert(isDeepStrictEqual(verifyRules(io,rights),value.rights));
	else {
		assert(!value.bridge && !lstatSync(receiptPath(request,"install-rights"),{throwIfNoEntry:false}));
		for(const rule of rights) {
			if(rule.kind.startsWith("ValidatingAdmission"))continue;
			const ns="namespace" in rule.metadata && typeof rule.metadata.namespace==="string" ? ["-n",rule.metadata.namespace] : [];
			assert(io.call(["get",rule.kind.toLowerCase(),rule.metadata.name,...ns,"--ignore-not-found","-o","json"])==="");
		}
	}
	const projection=io.call(["get","secret",key,"-n",runnerNamespace,"--ignore-not-found","-o","json"]);
	if(value.bridge) {
		assert(value.bridge.podUid===instance.podUid && value.bridge.pod===job.runner_name);
		if(projection) {
			const meta=pilotJson(projection).metadata;
			assert(meta.uid===value.bridge.uid && meta.resourceVersion===value.bridge.resourceVersion &&
				meta.ownerReferences[0].uid===instance.podUid);
		}
	} else assert(!projection && !lstatSync(receiptPath(request,"bridge"),{throwIfNoEntry:false}));
	assert(isDeepStrictEqual(session(io),before) && isDeepStrictEqual(proof,scaleCreation(io,request)) &&
		scale(io,request).metadata.uid===proof.scaleUid);
	if(readOnly)return "PILOT_EXECUTOR_ABORTABLE";
	// Fence issue/bridge/install-rights before any DELETE. CAS losers cannot
	// send those requests, and the CSR approval admission pin is cleared.
	const stopped=compareAndWrite(io,before,{...value,...proof,state:"aborting",instance,conclusion});
	return finish(io,request,stopped,api);
}

function finish(io:Client,request:Request,before:ReturnType<typeof session>,api:Reader) {
	const {value}=before;
	const aborted=value.state==="aborting";
	assert(aborted || (value.state==="active" && value.usage==="withdrawn"));
	const {run,attempt}=request;
	const {job,conclusion}=terminal(io,request,value,api);
	assert(value.instance.runnerName===job.runner_name && value.instance.runnerId===job.runner_id &&
		(!aborted || value.conclusion===conclusion));
	const {binding}=exactReader(value.grant,io.config.namespaceUid);
	const missing=(resource:string,name:string,namespace:string)=>io.call(["get",resource,name,"-n",namespace,
		"--ignore-not-found","-o","json"])==="";
	assert(missing("rolebinding",binding.metadata.name,pilotNamespace));
	const path=receiptPath(request,"remove");
	if(value.bridge)removeBridge(io,request,value);
	assert(missing("secret","pilot-bridge-"+request.operation,runnerNamespace));
	if(!lstatSync(path,{throwIfNoEntry:false})) {
		const current=scale(io,request);
		assert(current.metadata.uid===value.scaleUid);
		const preconditions={uid:value.scaleUid,resourceVersion:current.metadata.resourceVersion};
		recordIntent(request,"remove",preconditions);
		try { io.call(["delete","--raw","/apis/actions.github.com/v1alpha1/namespaces/"+runnerNamespace+
			"/autoscalingrunnersets/"+pilotPool,"-f","-"],JSON.stringify({apiVersion:"v1",kind:"DeleteOptions",preconditions,
			propagationPolicy:"Foreground"})); } catch { /* read only below */ }
	} else {
		const record=pilotJson(localSource(path).text);
		assert(record.request===digest(request) && record.value.uid===value.scaleUid);
	}
	assert(missing("autoscalingrunnerset",pilotPool,runnerNamespace) && missing("pod",value.instance.runnerName,runnerNamespace) &&
		missing("ephemeralrunner",value.instance.runnerName,runnerNamespace));
	const registered=api.json("actions/runners?per_page=100");
	assert(registered.total_count===registered.runners.length && !registered.runners.some((r:any)=>
		r.name===value.instance.runnerName || r.id===value.instance.runnerId));
	const listeners=pilotJson(io.call(["get","autoscalinglisteners","-n","arc-systems","-l",
		"actions.github.com/scale-set-name="+pilotPool,"-o","json"]));
	assert(!listeners.metadata?.continue && listeners.items.length===0);
	if(value.rights)removeRights(io,request,value);
	noReader(io,value.grant);
	const item={operation:request.operation,run,attempt,podUid:value.instance.podUid,removedPodUid:value.instance.podUid,conclusion,
		...(aborted ? {authorization:"not-issued",scaleUid:value.scaleUid,removedScaleUid:value.scaleUid} :
			{authorization:"withdrawn",leaseUid:value.receipt.uid,removedLeaseUid:value.receipt.uid})};
	compareAndWrite(io,before,{installation:value.installation,issuer:value.issuer,state:"clean",operation:value.operation,
		previous:[...value.previous,item]});
}

async function monitor(io:Client,request:Request,before:ReturnType<typeof session>,api:Reader) {
	const {value}=before;
	assert(value.state==="active" && value.usage==="claimed");
	const end=Math.min(request.expires,Date.now()+55000);
	let received=false;
	try {
		while(Date.now()<end) {
			const native=publication(request,api,false);
			assert(isDeepStrictEqual(approved(io,request,native),value.grant));
			const {instance,probe}=verifyUnit(io,request,native,value.scaleUid);
			assert(isDeepStrictEqual(instance,value.instance) && probe.processId===value.approved.processId);
			if(!probe.credentialReaders.length){ received=true; break; }
			await new Promise(resolve=>setTimeout(resolve,1000));
		}
	} finally {
		await withdraw(io,request,before,received);
	}
	assert(received);
}

if(import.meta.main) {
	try {
		const [action]=process.argv.slice(2);
		assert(action && process.argv.length===3);
		const early=action==="ready" || action==="capacity";
		const request:Request=readPilotAuthority(early?action+".json":"executor.json",controlRoot);
		if(action==="render") {
			const io=controlClient("installer");
			io.isolation();
			assert(uuid.test(request.operation));
			const declaration=pilotDeclarations(io.config,request.runtime,request.operation);
			createOnce(receiptPath(request,"declarations"),JSON.stringify(declaration));
			console.info("PILOT_EXECUTOR_RENDERED");
		} else {
			const environment={PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/nonexistent"};
			const repo=previewArtifactReader(environment,authorityText("github",controlRoot).trim(),request.directory);
			// The repository read token cannot authenticate an App-only endpoint.
			// Resolve that single resource at the original App owner's boundary.
			const api={read:repo.read,json(path:string) {
				if(path!=="installation")return repo.json(path);
				const result=readPilotAuthority("app-installation.json",controlRoot);
				checkPilotWindow(result.observedAt,result.expires);
				assert(result.repository===repository && result.path==="repos/"+repository+"/installation");
				return result.installation;
			}};
			const result=early ? readiness(action,api) : await pilotExecutor(action,request,api);
			console.info(result ?? "PILOT_EXECUTOR_"+action.toUpperCase()+"_CONFIRMED");
		}
	} catch (error) {
		const code=error instanceof Error && /^PILOT_(CONTROLLER|REGISTRATION|CAPACITY)_(UNKNOWN|INSUFFICIENT)$/u.test(error.message) ?
			error.message:"PILOT_EXECUTOR_UNCONFIRMED";
		console.error(code);process.exitCode=code.endsWith("_INSUFFICIENT")?2:1;
	}
}

function verifyRules(io:Client,declarations:any[]) {
	const receipts=[];
	for(const expected of declarations) {
		const live=io.get(expected.kind.toLowerCase(),expected.metadata.name,expected.metadata.namespace);
		assert(live.apiVersion===expected.apiVersion && live.kind===expected.kind && live.metadata.uid &&
			live.metadata.resourceVersion && !live.metadata.deletionTimestamp && live.metadata.name===expected.metadata.name &&
			live.metadata.namespace===expected.metadata.namespace);
		for(const key of ["rules","subjects","roleRef","spec"])assert(isDeepStrictEqual(live[key],expected[key]));
		if(expected.kind==="ValidatingAdmissionPolicy")
			assert(live.metadata.generation>0 && live.status.observedGeneration===live.metadata.generation &&
				live.status.typeChecking && !live.status.typeChecking.expressionWarnings?.length);
		receipts.push({uid:live.metadata.uid,resourceVersion:live.metadata.resourceVersion,kind:live.kind,
			name:live.metadata.name,namespace:live.metadata.namespace??"",apiVersion:live.apiVersion});
	}
	return receipts;
}

function connect(io:Client,request:Request,before:ReturnType<typeof session>,api:Reader,action:string) {
	const {value}=before;
	assert(value.state==="started" && !value.bridge);
	const native=publication(request,api,false);
	const grant=approved(io,request,native);
	assert(isDeepStrictEqual(value.grant,grant));
	const pod=native.job.runner_name;
	const key="pilot-bridge-"+request.operation;
	const rules=[...bridgeRules(key,pod),...csrAccess(grant,io.config)];
	if(action==="permissions") {
		createOnce(receiptPath(request,"rights"),JSON.stringify({apiVersion:"v1",kind:"List",items:rules}));
		return;
	}
	const scaleSet=scale(io,request);
	assert(scaleSet.metadata.uid===value.scaleUid);
	const runner=io.get("ephemeralrunner",pod,runnerNamespace);
	const parent=runner.metadata.ownerReferences[0].name;
	assert(/^[a-z0-9][a-z0-9-]{0,62}$/u.test(parent));
	const set=io.get("ephemeralrunnerset",parent,runnerNamespace);
	const instance=verifyRunner(pilotScaleSet(request.runtime,request.operation),scaleSet,set,runner,
		io.get("pod",pod,runnerNamespace),native.job);
	assert(!value.previous.some((item:any)=>item.podUid===instance.podUid));
	if(action==="install-rights")return installRights(io,request,before,rules,instance);
	assert(isDeepStrictEqual(instance,value.instance));
	const installed=verifyRules(io,rules);
	assert(isDeepStrictEqual(value.rights,installed));
	recordIntent(request,"bridge",{pod,uid:instance.podUid});
	const pending=compareAndWrite(io,before,{...value,state:"connecting",instance});
	const token=pilotJson(io.call(["create","--raw","/api/v1/namespaces/"+runnerNamespace+
		"/serviceaccounts/pilot-dispatch-bridge/token","-f","-"],JSON.stringify({
		apiVersion:"authentication.k8s.io/v1",kind:"TokenRequest",spec:{audiences:[request.runtime.controlAudience],
			expirationSeconds:600,boundObjectRef:{apiVersion:"v1",kind:"Pod",name:pod,uid:instance.podUid}}})));
	const expiry=Date.parse(token.status.expirationTimestamp);
	assert(expiry>Date.now() && expiry<=Math.min(Date.now()+600000,grant.expires) && token.status.token);
	const projected={apiVersion:"v1",kind:"Secret",immutable:true,type:"Opaque",
		metadata:{name:key,namespace:runnerNamespace,ownerReferences:[{apiVersion:"v1",kind:"Pod",name:pod,uid:instance.podUid}]},
		data:{token:Buffer.from(token.status.token).toString("base64")}};
	const secret=pilotJson(io.call(["create","-f","-","-o","json"],JSON.stringify(projected)));
	assert(secret.metadata.uid && secret.metadata.resourceVersion && secret.metadata.name===key && secret.immutable &&
		isDeepStrictEqual(secret.data,projected.data) && isDeepStrictEqual(secret.metadata.ownerReferences,projected.metadata.ownerReferences));
	compareAndWrite(io,pending,{...value,bridge:{pod,podUid:instance.podUid,uid:secret.metadata.uid,
		resourceVersion:secret.metadata.resourceVersion,expiry}});
}

function removeBridge(io:Client,request:Request,value:any) {
	const name="pilot-bridge-"+request.operation;
	const query=()=>io.call(["get","secret",name,"-n",runnerNamespace,"--ignore-not-found","-o","json"]);
	const current=query();
	if(!current)return;
	const {metadata}=pilotJson(current);
	assert(metadata.name===name && metadata.namespace===runnerNamespace && metadata.uid===value.bridge.uid &&
		metadata.resourceVersion===value.bridge.resourceVersion && metadata.ownerReferences[0].uid===value.bridge.podUid);
	const preconditions={uid:metadata.uid,resourceVersion:metadata.resourceVersion};
	recordIntent(request,"unproject",preconditions);
	try {io.call(["delete","--raw","/api/v1/namespaces/"+runnerNamespace+"/secrets/"+name,"-f","-"],
		JSON.stringify({apiVersion:"v1",kind:"DeleteOptions",preconditions}));} catch { /* check original */ }
	assert(query()==="");
}

// Materialize only this mechanically derived attempt's declarations.
// Fixed admission must be in force before any CSR or attach grant. The
// installer cannot bootstrap itself through an unconstrained binding.
function installRights(io:Client,request:Request,before:ReturnType<typeof session>,rules:any[],instance:ReturnType<typeof verifyRunner>) {
	const {value}=before;
	assert(!value.rights && isDeepStrictEqual(pilotJson(localSource(receiptPath(request,"rights")).text),
		{apiVersion:"v1",kind:"List",items:rules}));
	const fence=rules.filter(r=>r.kind.startsWith("ValidatingAdmission"));
	const access=rules.filter(r=>!r.kind.startsWith("ValidatingAdmission"));
	verifyRules(io,fence);
	io.review("escalate","clusterroles",false,undefined,undefined,"rbac.authorization.k8s.io");
	io.review("bind","clusterroles",false,undefined,undefined,"rbac.authorization.k8s.io");
	for(const rule of access) {
		const dry=pilotJson(io.call(["create","--dry-run=server","-f","-","-o","json"],JSON.stringify(rule)));
		assert(dry.kind===rule.kind && dry.metadata.name===rule.metadata.name &&
			isDeepStrictEqual(dry.rules,rule.rules) && isDeepStrictEqual(dry.subjects,rule.subjects) && isDeepStrictEqual(dry.roleRef,rule.roleRef));
	}
	recordIntent(request,"install-rights",digest(rules));
	const pending=compareAndWrite(io,before,{...value,state:"installing-rights",instance});
	for(const [i,rule] of rules.entries()) {
		if(rule.kind.startsWith("ValidatingAdmission"))continue;
		checkPilotWindow(request.notBefore,request.expires);
		const created=pilotJson(io.call(["create","-f","-","-o","json"],JSON.stringify(rule)));
		const {uid,resourceVersion}=created.metadata;
		assert(uid && resourceVersion && created.metadata.name===rule.metadata.name);
		recordIntent(request,"right-"+i,{uid,resourceVersion});
	}
	const rights=verifyRules(io,rules);
	for(const [i,item] of rights.entries()){
		if(item.kind.startsWith("ValidatingAdmission"))continue;
		const {uid,resourceVersion}=item;
		assert(isDeepStrictEqual(pilotJson(localSource(receiptPath(request,"right-"+i)).text),
			{request:digest(request),value:{uid,resourceVersion}}));
	}
	compareAndWrite(io,pending,{...value,rights,instance});
}

function removeRights(io:Client,request:Request,value:any) {
	const expected=[...bridgeRules("pilot-bridge-"+request.operation,value.instance.runnerName),
		...csrAccess(value.grant,io.config)];
	assert(Array.isArray(value.rights) && value.rights.length===expected.length);
	for(const [index,rule] of expected.entries()) {
		if(rule.kind.startsWith("ValidatingAdmission"))continue;
		const item=value.rights[index];
		const proof=pilotJson(localSource(receiptPath(request,"right-"+index)).text);
		assert(isDeepStrictEqual(proof,{request:digest(request),value:{uid:item.uid,resourceVersion:item.resourceVersion}}));
		assert(item.uid && item.resourceVersion && item.kind===rule.kind && item.name===rule.metadata.name &&
			item.namespace===("namespace" in rule.metadata?rule.metadata.namespace:"") && item.apiVersion==="rbac.authorization.k8s.io/v1");
		const query=()=>io.call(["get",item.kind.toLowerCase(),item.name,...(item.namespace?["-n",item.namespace]:[]),
			"--ignore-not-found","-o","json"]);
		const text=query();
		if(!text)continue;
		const {metadata}=pilotJson(text);
		assert(metadata.uid===item.uid && metadata.resourceVersion===item.resourceVersion && !metadata.deletionTimestamp);
		recordIntent(request,"uninstall-"+index,item);
		const path="/apis/"+item.apiVersion+"/"+(item.namespace?"namespaces/"+item.namespace+"/":"")+
			item.kind.toLowerCase()+"s/"+item.name;
		try{io.call(["delete","--raw",path,"-f","-"],JSON.stringify({apiVersion:"v1",kind:"DeleteOptions",
			preconditions:{uid:item.uid,resourceVersion:item.resourceVersion}}));}catch{/* read only */}
		assert(query()==="");
	}
}
