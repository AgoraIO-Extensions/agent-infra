import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withControlFiles } from "../pilot-authority.ts";
import { checkPastExecutions } from "../pilot-history.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotKey, pilotNamespace } from "../pilot-version.ts";
import { approvalName, controlClient, controlRoles, journalName, uuid, validatePrincipals } from "./pilot-control.ts";
import { initialChannel, initialRecord as read } from "./pilot-initial-source.ts";
import { cutover } from "./pilot-cutover.ts";
import { initialPin } from "./pilot-origin.ts";
import { names, pins, checkPin, verifyOriginals } from "./pilot-initial-records.ts";
import { initialFence } from "./pilot-initial-policy.ts";
import { checkedHistory } from "./pilot-custody.ts";
import { createOnce } from "./pilot-registration.ts";
import { csrFence, initialAccounts } from "./pilot-runtime.ts";
import { session, sessionApi, sessionKey, sessionName } from "./pilot-session.ts";

const hash = (value:unknown) => pilotDigest(JSON.stringify(value));

// Shared plan readers must never resolve a path against their own account.
export const privateKubectlSuffix="/.local/state/agent-infra/tools/pilot-initial/kubectl-v1.36.1";
export function privateKubectlPath(path:string) {
	return typeof path==="string" && isAbsolute(path) && normalize(path)===path && !/[\x00-\x1f\x7f]/u.test(path) &&
		path.length>privateKubectlSuffix.length && path.endsWith(privateKubectlSuffix);
}

// These are three separately retained originals. Neither the bootstrap
// proposal nor a copy made by the session being checked can supply a pin.
export function initialMaterial(current=true) {
	const plan = read("initial");
	const history = read("initial-history");
	const barred = read("initial-bar");
	const {control,directory,operator,change,runnerUid,notBefore,expires,historySha256,cleanupSha256} = plan;
	const legacy=!Object.hasOwn(plan,"version");
	const {version:format,manager,device,inode}=plan;
	if(!legacy){
		assert(format===2 && Number.isSafeInteger(device) && Number.isSafeInteger(inode));
		const {context,binary,sha256}=manager;
		assert(typeof context==="string" && context &&
			(["/opt/homebrew/bin/kubectl","/usr/local/bin/kubectl"].includes(binary) || privateKubectlPath(binary)) &&
			/^[a-f0-9]{64}$/u.test(sha256) && isDeepStrictEqual(manager,{context,binary,sha256}));
	}
	assert(uuid.test(change) && typeof runnerUid==="string" && runnerUid &&
		isDeepStrictEqual(plan,{control,directory,operator,change,runnerUid,notBefore,expires,historySha256,cleanupSha256,...(!legacy && {version:format,manager,device,inode})}));
	validatePrincipals(control);
	const {installation,namespaceUid,clusterUid,subjects} = control;
	const {server,caSha256,kubectlSha256,groups,initialTip}=control;
	assert(isDeepStrictEqual(control,{installation,namespaceUid,clusterUid,subjects,groups,initialTip,server,caSha256,kubectlSha256}) &&
		/^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/u.test(server) &&
		[caSha256,kubectlSha256].every(v=>typeof v==="string" && /^[a-f0-9]{64}$/u.test(v)));
	assert(isDeepStrictEqual(initialTip,initialPin(history)));
	const common = {installation,namespaceUid,clusterUid};
	const custodian = subjects.custodian;
	const issuer = subjects.installer;
	if(current)checkPilotWindow(plan.notBefore,plan.expires);
	const {versions,origin}=checkedHistory({value:history,object:{metadata:{}}});
	const {version,checkSha256,reviewSha256,decisionSha256}=barred;
	pilotKey(version);
	assert(isDeepStrictEqual(barred,{version,checkSha256,reviewSha256,decisionSha256}) &&
		origin.barredSha256===pilotDigest(version) && checkSha256===origin.checkSha256 &&
		reviewSha256===origin.reviewSha256 && decisionSha256===origin.decisionSha256);
	assert(hash(history)===plan.historySha256 && plan.cleanupSha256===origin.cutoverSha256 &&
		isDeepStrictEqual(history,{...common,custodian,origin,events:history.events,sequence:initialTip.sequence,sha256:initialTip.sha256}) &&
		[...versions.values()].every(v=>v.state==="void" || v.state==="confirmed"));
	// Pin the entire short-lived observation for this call only. It is not
	// part of the proposal, Lease, registration origin or durable intent.
	const checkpoint=current ? cutover(control,origin.cutoverSha256) : undefined;
	if(checkpoint) {
		const {scope,proof,revision}=checkpoint;
		// Existing dedicated installations reconcile the original Lease.
		assert(scope.previous.length===0 && proof.revisionNow===revision);
		if(scope.review) {
			assert(scope.review.runnerUid===runnerUid && proof.review.change===change &&
				proof.review.planSha256===hash(plan) && proof.observedThrough>=notBefore &&
				proof.review.all.history.inventorySha256===origin.inventorySha256);
		}
	}
	const approval = {...common,custodian,approvals:[]};
	// The old shared lane has no dedicated operation, holder, binding or
	// removal receipt. Bind the independent cutover instead of inventing one.
	const value = {installation,issuer,state:"clean",previous:[],cutoverSha256:origin.cutoverSha256};
	const annotation = {"agent-infra.agora.io/pilot-initial":hash(plan)};
	const secret = (name:string,record:unknown) => {
		const bytes = Buffer.from(JSON.stringify(record));
		assert(bytes.length<=1048576);
		return {apiVersion:"v1",kind:"Secret",metadata:{namespace:pilotNamespace,name,annotations:annotation},type:"Opaque",
			data:{record:bytes.toString("base64")}};
	};
	const lease = {apiVersion:sessionApi,kind:"Lease",metadata:{namespace:pilotNamespace,name:sessionName,
		annotations:{...annotation,[sessionKey]:JSON.stringify(value)}},spec:{}};
	const records=[secret(journalName,history),secret(approvalName,approval),lease];
	const fence=initialFence(control,operator,hash(plan),legacy);
	const roles=controlRoles(control);
	const rules=[...initialAccounts(control),...csrFence(control),...roles.filter(rule=>rule.kind==="Role"),
		...roles.filter(rule=>rule.kind==="RoleBinding")].map(rule=>({...rule,metadata:{...rule.metadata,annotations:annotation}}));
	const proposal = {apiVersion:"v1",kind:"List",items:[...fence,...records,...rules]};
	if(checkpoint)checkPilotWindow(notBefore,Math.min(expires,checkpoint.validUntil));
	return {legacy,plan,control,directory,history,approval,value,rules,records,fence,proposal,checkpoint};
}

export function initialControl(action:"prepare"|"verify") {
	return withControlFiles(()=>runInitialControl(action));
}

function runInitialControl(action:"prepare"|"verify") {
	const original = initialMaterial();
	assert(!original.legacy);
	const {directory,proposal,control,history,approval,value} = original;
	if(action==="prepare"){
		const stat=lstatSync(directory);
		assert(stat.dev===original.plan.device && stat.ino===original.plan.inode && realpathSync(directory)===directory && stat.isDirectory() && stat.uid===process.getuid?.() &&
			(stat.mode&0o7777)===0o700 && isDeepStrictEqual(initialMaterial(),original));
		const channel=initialChannel();
		if(channel)checkPilotWindow(original.plan.notBefore,Math.min(original.plan.expires,original.checkpoint!.validUntil,channel.deadline));
		// No Kubernetes client is created, and no token or new identity is minted.
		createOnce(join(directory,"pilot-initial.json"),JSON.stringify(proposal));
		return;
	}
	assert(action==="verify");
	const io=controlClient(["installer","writer","custodian"]);
	io.isolation();
	const {approvalUid,journalUid,...pinned} = io.config;
	assert(isDeepStrictEqual(pinned,control) && approvalUid!==journalUid);
	const anchored=pins(original);
	assert(!anchored.unsettled.length && anchored.receipts.length===names(original).length);
	const approved=io.read(approvalName);
	const witnessed=io.read(journalName);
	assert(isDeepStrictEqual(approved.value,approval) && isDeepStrictEqual(witnessed.value,history));
	checkPin(original.records[0]!,witnessed.object,anchored.receipts[original.fence.length]);
	checkPin(original.records[1]!,approved.object,anchored.receipts[original.fence.length+1]);
	if(io.role==="installer"){
		const actual=session(io);
		assert(isDeepStrictEqual(actual.value,value));
		assert(isDeepStrictEqual(requireCleanCheckpoint(actual),original.checkpoint));
		verifyOriginals(io,original,anchored);
		assert(isDeepStrictEqual(actual,session(io)));
	}
	assert(isDeepStrictEqual(anchored,pins(original)));
	assert(isDeepStrictEqual(approved,io.read(approvalName)) && isDeepStrictEqual(witnessed,io.read(journalName)) &&
		isDeepStrictEqual(initialMaterial(),original));
}

// Empty previous[] is valid only for the independently witnessed first Lease.
// The same current checkpoint also prevents a stale post-cleanup copy from
// silently making a later run look like a fresh installation.
export function requireCleanCheckpoint(current:ReturnType<typeof session>) {
	const proof = read("execution-clean");
	const {lease,value} = current;
	const {installation,issuer,operation,previous} = value;
	checkPilotWindow(proof.observedAt,proof.expires);
	checkPastExecutions(previous);
	assert(previous.every((item:any)=>["success","failure","cancelled","timed_out"].includes(item.conclusion)));
	const cutoverSha256=hash(read("initial-cleanup"));
	const start = previous.length ? {operation} : {cutoverSha256};
	const checkpoint=cutover(read("initial").control,cutoverSha256);
	const {scope}=checkpoint;
	assert(isDeepStrictEqual(previous.slice(0,scope.previous.length),scope.previous));
	if(previous.length)assert(uuid.test(operation) && previous.at(-1).operation===operation);
	else assert(typeof value.cutoverSha256==="string" && !lease.spec.holderIdentity &&
		lease.metadata.annotations["agent-infra.agora.io/pilot-initial"]===hash(read("initial")));
	assert(isDeepStrictEqual(value,{installation,issuer,...start,state:"clean",previous}) &&
		isDeepStrictEqual(proof,{installation,issuer,...start,cutoverSha256,uid:lease.metadata.uid,resourceVersion:lease.metadata.resourceVersion,
			observedAt:proof.observedAt,expires:proof.expires,previousSha256:hash(previous)}));
	return checkpoint;
}

if (import.meta.main) {
	try {
		const action=process.argv[2];
		assert(!process.execArgv.length && process.argv.length===3 && (action==="prepare" || action==="verify") &&
			!process.env.NODE_PATH && !process.env.NODE_OPTIONS && !process.env.LD_PRELOAD);
		initialControl(action);
		console.info(action==="prepare"?"PILOT_INITIAL_PROPOSAL_ONLY":"PILOT_INITIAL_ROLE_VERIFIED");
	} catch { console.error("PILOT_INITIAL_UNCONFIRMED");process.exitCode=1; }
}
