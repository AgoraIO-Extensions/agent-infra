import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPastExecutions } from "../pilot-history.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotNamespace } from "../pilot-version.ts";
import { approvalName, controlClient, controlRoles, controlRoot, journalName, uuid, validatePrincipals } from "./pilot-control.ts";
import { checkedHistory } from "./pilot-custody.ts";
import { createOnce } from "./pilot-registration.ts";
import { csrFence, initialAccounts } from "./pilot-runtime.ts";
import { session, sessionApi, sessionKey, sessionName } from "./pilot-session.ts";

const read = (name:string) => readPilotAuthority(name+".json",controlRoot);
const hash = (value:unknown) => pilotDigest(JSON.stringify(value));

// These are three separately retained originals. Neither the bootstrap
// proposal nor a copy made by the session being checked can supply a pin.
function initial() {
	const plan = read("initial");
	const history = read("initial-history");
	const cleanup = read("initial-cleanup");
	const {control,directory,firstVoid} = plan;
	validatePrincipals(control);
	const {installation,namespaceUid,clusterUid,subjects} = control;
	const {server,caSha256,kubectlSha256,groups,initialTip}=control;
	assert(isDeepStrictEqual(control,{installation,namespaceUid,clusterUid,subjects,groups,initialTip,server,caSha256,kubectlSha256}) &&
		/^https:\/\/[a-z0-9.-]+(?::[1-9]\d{0,4})?$/u.test(server) &&
		[caSha256,kubectlSha256].every(v=>typeof v==="string" && /^[a-f0-9]{64}$/u.test(v)));
	assert(isDeepStrictEqual(control.initialTip,{sequence:plan.sequence,sha256:plan.sha256}));
	const common = {installation,namespaceUid,clusterUid};
	const custodian = subjects.custodian;
	const issuer = subjects.installer;
	checkPilotWindow(plan.notBefore,plan.expires);
	assert(hash(history) === plan.historySha256 && hash(cleanup) === plan.cleanupSha256 &&
		isDeepStrictEqual(history,{...common,custodian,events:history.events,sequence:plan.sequence,sha256:plan.sha256}) &&
		isDeepStrictEqual(cleanup,{...common,issuer,operation:cleanup.operation,previous:[],observedAt:cleanup.observedAt,expires:cleanup.expires}) &&
		uuid.test(cleanup.operation));
	checkPilotWindow(cleanup.observedAt,cleanup.expires);
	const {versions,operations} = checkedHistory({value:history,object:{metadata:{}}});
	const tombstone = versions.get(firstVoid.version);
	assert(tombstone?.state === "void" && tombstone.operation === firstVoid.operation &&
		!operations.has(cleanup.operation) && [...versions.values()].every(v => v.state === "void" || v.state === "confirmed"));
	const approval = {...common,custodian,approvals:[]};
	const value = {installation,issuer,operation:cleanup.operation,state:"clean",previous:[]};
	const secret = (name:string,record:unknown) => {
		const bytes = Buffer.from(JSON.stringify(record));
		assert(bytes.length<=1048576);
		return {apiVersion:"v1",kind:"Secret",metadata:{namespace:pilotNamespace,name},type:"Opaque",
			data:{record:bytes.toString("base64")}};
	};
	const lease = {apiVersion:sessionApi,kind:"Lease",metadata:{namespace:pilotNamespace,name:sessionName,
		annotations:{[sessionKey]:JSON.stringify(value)}},spec:{holderIdentity:cleanup.operation}};
	const rules = [...controlRoles(control),...initialAccounts(control),...csrFence(control)];
	const proposal = {apiVersion:"v1",kind:"List",items:[secret(approvalName,approval),secret(journalName,history),lease,...rules]};
	return {control,directory,history,approval,value,rules,proposal};
}

export function initialControl(action:"prepare"|"verify") {
	const original = initial();
	const {directory,proposal,control,history,approval,value,rules} = original;
	if(action==="prepare"){
		const stat=lstatSync(directory);
		assert(realpathSync(directory)===directory && stat.isDirectory() && stat.uid===process.getuid?.() &&
			(stat.mode&0o7777)===0o700 && isDeepStrictEqual(initial(),original));
		// No Kubernetes client is created, and no token or new identity is minted.
		createOnce(join(directory,"pilot-initial.json"),JSON.stringify(proposal));
		return;
	}
	assert(action==="verify");
	const io=controlClient();
	assert(["installer","writer","custodian"].includes(io.role));
	io.isolation();
	const {approvalUid,journalUid,...pinned} = io.config;
	assert(isDeepStrictEqual(pinned,control) && approvalUid!==journalUid);
	const approved=io.read(approvalName);
	const witnessed=io.read(journalName);
	assert(isDeepStrictEqual(approved.value,approval) && isDeepStrictEqual(witnessed.value,history));
	if(io.role==="installer"){
		const actual=session(io);
		assert(isDeepStrictEqual(actual.value,value));
		requireCleanCheckpoint(actual);
		for (const rule of rules) {
			const ns="namespace" in rule.metadata ? rule.metadata.namespace : undefined;
			const object=io.get(rule.kind.toLowerCase(),rule.metadata.name,ns);
			assert(object.apiVersion===rule.apiVersion && object.kind===rule.kind &&
				object.metadata.name===rule.metadata.name && object.metadata.namespace===ns &&
				object.metadata.uid && object.metadata.resourceVersion && !object.metadata.deletionTimestamp);
			for (const field of ["rules","subjects","roleRef","spec","automountServiceAccountToken"] as const)
				if (field in rule) assert(isDeepStrictEqual(object[field],Reflect.get(rule,field)));
			if (rule.kind==="ValidatingAdmissionPolicy") assert(object.metadata.generation>0 &&
				object.status?.observedGeneration===object.metadata.generation && object.status.typeChecking &&
				!object.status.typeChecking.expressionWarnings?.length);
		}
		assert(isDeepStrictEqual(actual,session(io)));
	}
	assert(isDeepStrictEqual(approved,io.read(approvalName)) && isDeepStrictEqual(witnessed,io.read(journalName)) &&
		isDeepStrictEqual(initial(),original));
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
	assert(uuid.test(operation) && Array.isArray(previous) && (!previous.length || previous.at(-1).operation===operation) &&
		isDeepStrictEqual(value,{installation,issuer,operation,state:"clean",previous}) &&
		isDeepStrictEqual(proof,{installation,issuer,operation,uid:lease.metadata.uid,resourceVersion:lease.metadata.resourceVersion,
			observedAt:proof.observedAt,expires:proof.expires,previousSha256:hash(previous)}));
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
