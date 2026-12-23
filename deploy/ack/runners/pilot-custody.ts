import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotWindow, type WitnessLocation, type WitnessOwner } from "../pilot-current.ts";
import { pilotDigest, pilotJson, pilotKey, pilotSha256 } from "../pilot-version.ts";
import { approvalName, controlClient, controlRoot, journalName, roles, uuid, type ControlRole } from "./pilot-control.ts";
import { creationIntent, originalCreation } from "./pilot-creation.ts";
import { checkUnregistered, originOf } from "./pilot-origin.ts";
import { applyPilotEvent, createOnce, localSource, type State } from "./pilot-registration.ts";

type Client = ReturnType<typeof controlClient>;
type Snapshot = ReturnType<Client["read"]>;
export type Permission = { action: string; role: ControlRole; records: Record<string,string> };
export type Approval = {
	operation: string; version: string; state: "reserved" | "approved" | "revoked" | "superseded";
	notBefore: number; expires: number; permissions: Permission[];
	content?: { prefixSha256: string; sha256: string; scopeSha256: string; planSha256: string; installer: string;
		scope: {sourceSha:string} | {repository:string;ref:string;version:string} };
};

export function checkApproval(item: Approval) {
	pilotKey(item.version);
	assert(uuid.test(item.operation) && ["reserved","approved","revoked","superseded"].includes(item.state));
	assert(Number.isSafeInteger(item.notBefore) && Number.isSafeInteger(item.expires) && item.notBefore >= 0 &&
		item.notBefore < item.expires && Array.isArray(item.permissions));
	const keys = new Set<string>();
	for (const rule of item.permissions) {
		const key = rule.role + "/" + rule.action;
		assert(roles.includes(rule.role) && !keys.has(key) && /^[a-zA-Z-]+$/u.test(rule.action));
		keys.add(key);
		if (["submitted","requireTip","observed","confirmed"].includes(rule.action))
			assert(rule.role === "writer" && pilotSha256.test(rule.records.intent!) &&
				isDeepStrictEqual(rule.records,{intent:rule.records.intent}));
		if (item.state === "reserved") assert(["status","reserved","void","migrate","calculate"].includes(rule.action));
		if (["revoked","superseded"].includes(item.state))
			assert(["status","requireOriginal","pilot-status","pilot-revoked","lease-reconcile","lease-withdraw"].includes(rule.action));
		assert(rule.records && Object.values(rule.records).every(value => typeof value === "string" && value.length <= 256));
	}
	if (item.state === "reserved") assert(!item.content);
	else {
		const content = item.content;
		assert(content && [content.sha256,content.scopeSha256,content.planSha256,content.prefixSha256].every(value =>
			typeof value === "string" && pilotSha256.test(value)));
		const scope = content.scope;
		assert(("sourceSha" in scope && typeof scope.sourceSha === "string" && /^[a-f0-9]{40}$/u.test(scope.sourceSha) &&
			isDeepStrictEqual(scope,{sourceSha:scope.sourceSha})) || isDeepStrictEqual(scope,{
			repository:"AgoraIO-Extensions/agent-infra",ref:"refs/heads/main",version:item.version,
		}));
	}
}

// These two outputs must be delivered by their respective original
// custodians into separate, non-substitutable protected locations.
function compareCalculations(io:Client,reservation:Approval,item:Approval,witness:WitnessLocation["tip"]) {
	const {operation,version,content} = item;
	assert(content);
	const {sha256,scopeSha256,prefixSha256,planSha256} = content;
	const {installation,subjects} = io.config;
	const inventory = reservation.permissions.filter(rule => rule.action === "calculate");
	assert(inventory.length === 2 && inventory[0]!.records.inventory === inventory[1]!.records.inventory &&
		pilotSha256.test(inventory[0]!.records.inventory!));
	for (const role of ["custodian","writer"] as const) {
		const rule = inventory.find(row => row.role === role);
		assert(rule);
		const proof = readPilotAuthority(operation+"."+role+".measured.json",controlRoot);
		assert(isDeepStrictEqual(proof,{operation,version,installation,subject:subjects[role],witness,
			inventory:rule.records.inventory,sha256,scopeSha256,prefixSha256,planSha256}));
	}
}

export function witnessedCreation(io:Client,item:Approval,intent:string) {
	const {operation,version,content}=item;
	assert(content && content.installer===io.config.subjects.writer);
	const audit=readPilotAuthority(operation+".creation.json",controlRoot);
	assert(audit.createdAt>=item.notBefore && audit.createdAt<item.expires);
	return originalCreation({...content,operation,version,clusterUid:io.config.clusterUid,
		namespaceUid:io.config.namespaceUid},intent,audit);
}

export function checkedHistory(snapshot: Snapshot) {
	const {object,value} = snapshot;
	const versions = new Map<string, State>();
	const operations = new Map<string,string>();
	assert(Array.isArray(value.events) && value.events.length === value.sequence);
	const {origin,seed} = originOf(value);
	let sha256 = seed;
	for (const [i,text] of value.events.entries()) {
		const {sequence,sha256: previous,event} = pilotJson(text);
		assert(sequence === i+1 && previous === sha256 && JSON.stringify({sequence,sha256,event}) === text);
		checkUnregistered(origin,event.version);
		applyPilotEvent(versions,operations,event);
		sha256 = pilotDigest(text);
	}
	assert(sha256 === value.sha256);
	const tip = { sequence: value.sequence, sha256 };
	const location: WitnessLocation = {name:journalName,uid:object.metadata.uid,resourceVersion:object.metadata.resourceVersion,
		owner:value.custodian,tip};
	return {location, versions, operations, origin, seed};
}

export function approvedVersion(snapshot: Snapshot, operation: string): Approval {
	const values: Approval[] = snapshot.value.approvals;
	assert(Array.isArray(values) && new Set(values.map(v => v.operation)).size === values.length &&
		new Set(values.map(v => v.version)).size === values.length);
	for (const row of values) checkApproval(row);
	const matches = values.filter(row => row.operation === operation);
	assert(matches.length === 1);
	return matches[0]!;
}

// An owner command is itself a pre-authorized, immutable change. Never infer
// an empty remote log from a missing object, or retry an ambiguous PUT.
function store(io: Client, before: Snapshot, value: unknown, action: "apply" | "reconcile", change: string) {
	const { object } = before;
	assert(io.role === "custodian" && uuid.test(change));
	const { directory } = readPilotAuthority("custody.json",controlRoot);
	const stat = lstatSync(directory);
	assert(realpathSync(directory) === directory && stat.isDirectory() && stat.uid === process.getuid?.() &&
		(stat.mode & 0o7777) === 0o700);
	const path = join(directory,"pilot-change-" + change);
	const data = Buffer.from(JSON.stringify(value));
	assert(data.length <= 1048576);
	const {name,uid,resourceVersion} = object.metadata;
	const digest = pilotDigest(data);
	if (action === "apply") {
		assert(isDeepStrictEqual(before,io.read(name)));
		createOnce(path,JSON.stringify({name,uid,resourceVersion,digest}));
		const updated = {...object,data:{record:data.toString("base64")}};
		try { io.call(["replace","-f","-","-o","json"],JSON.stringify(updated)); }
		catch { /* Only the original readback may resolve this attempt. */ }
	}
	const original = pilotJson(localSource(path).text);
	const final = io.read(name);
	assert(original.name === name && original.uid === uid && original.digest === digest &&
		final.object.metadata.uid === uid && final.object.metadata.resourceVersion !== original.resourceVersion &&
		isDeepStrictEqual(final.value,value));
}

export function custody(action: "check" | "apply" | "reconcile", change: string) {
	assert(uuid.test(change) && ["check","apply","reconcile"].includes(action));
	const io = controlClient("custodian");
	io.isolation();
	const proposal = readPilotAuthority(change + ".change.json",controlRoot);
	assert(proposal.change === change && proposal.installation === io.config.installation);
	const snapshot = io.read(proposal.kind === "event" ? journalName : approvalName);
	const { uid,resourceVersion } = snapshot.object.metadata;
	assert(uid === proposal.uid);
	if (action === "reconcile") {
		assert(resourceVersion !== proposal.resourceVersion && pilotDigest(JSON.stringify(snapshot.value)) === proposal.nextSha256);
		store(io,snapshot,snapshot.value,action,change);
		return;
	}
	checkPilotWindow(proposal.notBefore,proposal.expires);
	assert(resourceVersion === proposal.resourceVersion && pilotDigest(JSON.stringify(snapshot.value)) === proposal.previousSha256);
	const next = structuredClone(snapshot.value);
	const history = checkedHistory(io.read(journalName));
	if (proposal.kind === "event") {
		const { sequence, sha256, event } = pilotJson(proposal.record);
		checkUnregistered(history.origin,event.version);
		const approval = approvedVersion(io.read(approvalName),event.operation);
		checkPilotWindow(approval.notBefore,approval.expires);
		assert(approval.version === event.version && proposal.operation === event.operation &&
			["reserved","approved"].includes(approval.state) &&
			(approval.state === "approved" || ["reserved","void"].includes(event.state)));
		assert(sequence === next.sequence+1 && sha256 === next.sha256 &&
			proposal.record === JSON.stringify({sequence,sha256,event}));
		if (event.state === "submitted") {
			const {operation,version,content} = approval;
			assert(content && content.installer === io.config.subjects.writer &&
				event.intent === creationIntent({...content,operation,version,namespaceUid:io.config.namespaceUid,clusterUid:io.config.clusterUid}));
		}
		if (event.state==="observed" || event.state==="confirmed") {
			const original=witnessedCreation(io,approval,event.intent);
			assert(original.uid===event.uid);
		}
		applyPilotEvent(history.versions,history.operations,event);
		next.events.push(proposal.record);
		next.sequence = sequence;
		next.sha256 = pilotDigest(proposal.record);
		checkedHistory({object:snapshot.object,value:next});
	} else {
		const item: Approval = proposal.approval;
		checkUnregistered(history.origin,item.version);
		checkApproval(item);
		assert(proposal.operation === item.operation && item.operation !== change &&
			(!item.content || item.content.installer === io.config.subjects.writer));
		const old: Approval | undefined = next.approvals.find((row: Approval) => row.operation === item.operation);
		const state = history.versions.get(item.version);
		if (proposal.kind === "reserve") {
			assert(!old && !state && !history.operations.has(item.operation) && item.state === "reserved");
			next.approvals.push(item);
		} else {
			assert(old && old.version === item.version && state?.operation === item.operation);
			if (proposal.kind === "approve") {
				assert(state.state === "reserved" && old.state === "reserved" && item.state === "approved");
				compareCalculations(io,old,item,history.location.tip);
			}
			else assert(["revoke","supersede"].includes(proposal.kind) && old.state === "approved" &&
				item.state === (proposal.kind === "revoke" ? "revoked" : "superseded") && isDeepStrictEqual(old.content,item.content));
			next.approvals[next.approvals.indexOf(old)] = item;
		}
		approvedVersion({object:snapshot.object,value:next},item.operation);
	}
	assert(pilotDigest(JSON.stringify(next)) === proposal.nextSha256);
	if (action === "check") return;
	assert(isDeepStrictEqual(proposal,readPilotAuthority(change+".change.json",controlRoot)));
	checkPilotWindow(proposal.notBefore,proposal.expires);
	store(io,snapshot,next,"apply",change);
}

export function installedWitness(): WitnessOwner {
	const io = controlClient("custodian");
	const read = () => io.read(journalName);
	return {
		async read() { return checkedHistory(read()).location; },
		async history(through) {
			const value=read();
			checkedHistory(value);
			return value.value.events.slice(0,through);
		},
		async advance(previous,next) {
			const { activeChange } = readPilotAuthority("custody.json",controlRoot);
			const proposal = readPilotAuthority(activeChange+".change.json",controlRoot);
			assert(proposal.kind === "event" && isDeepStrictEqual(checkedHistory(read()).location,previous) &&
				pilotDigest(proposal.record) === next.sha256 && next.sequence === previous.tip.sequence+1);
			custody("apply",activeChange);
		},
	};
}

if (import.meta.main) {
	try {
		const [action,change] = process.argv.slice(2);
		assert(process.argv.length === 4 && change && (action === "check" || action === "apply" || action === "reconcile"));
		custody(action,change);
		console.info(action === "check" ? "PILOT_CUSTODY_CHECKED" : "PILOT_CUSTODY_CONFIRMED");
	} catch {
		console.error("PILOT_CUSTODY_UNCONFIRMED");
		process.exitCode=1;
	}
}
