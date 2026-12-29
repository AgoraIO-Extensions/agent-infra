import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotBinding, checkPilotPaths, pilotDigest, pilotJson, pilotMaxBytes, pilotRepositorySha256, reviewedMaterials } from "../pilot-version.ts";
import { approvalName, type controlClient, controlRoot, journalName } from "./pilot-control.ts";
import { creationIntent, originalCreation } from "./pilot-creation.ts";
import { approvedVersion, checkedHistory } from "./pilot-custody.ts";
import { localSource, type State } from "./pilot-registration.ts";
import { pilotAliasTarget } from "./pilot-version-source.ts";
import { checkPrivateReview, type PilotPlan } from "./pilot-version-check.ts";

type Writer = ReturnType<typeof controlClient>;
export const historyFile = (root:string, n:number) => join(root,"pilot-history-"+String(n).padStart(12,"0")+".json");

export function originalLog(io:Writer, records:string) {
	const journal = io.read(journalName);
	const history = checkedHistory(journal);
	const events:string[] = journal.value.events;
	const originals = events.map((text,index)=>{
		const source = localSource(historyFile(records,index+1));
		assert.equal(source.text,text);
		return source;
	});
	const approvals = io.read(approvalName);
	const aligned = () => {
		for (const source of originals) source.requireUnchanged();
		assert.equal(readdirSync(records).filter(name=>name.startsWith("pilot-history-")).length,events.length);
		assert.deepEqual(readPilotAuthority("witness.json"),history.location.tip);
		assert.deepEqual(io.read(journalName),journal);
		assert.deepEqual(io.read(approvalName),approvals);
	};
	return { ...history, events, approvals, aligned };
}
type Log = ReturnType<typeof originalLog>;

// Historical identity is independent of today's grant. Never skip a missing
// first confirmation in favour of a later, more convenient checkpoint.
export function originalPlan(io:Writer, log:Log, records:string, repository:string, event:State) {
	const {operation,version} = event;
	const item = approvedVersion(log.approvals,operation);
	const {content} = item;
	assert(item.version===version && content && content.installer===io.config.subjects.writer);
	const directory = join(records,operation);
	const stat = lstatSync(directory);
	assert(realpathSync(directory)===directory && stat.isDirectory() && stat.uid===process.getuid?.() && (stat.mode&0o7777)===0o700);
	const matches = readdirSync(directory,{withFileTypes:true}).filter(file=>file.isFile())
		.map(file=>localSource(join(directory,file.name))).filter(file=>pilotDigest(file.text)===content.planSha256);
	assert.equal(matches.length,1);
	const source = matches[0]!;
	const plan:PilotPlan = pilotJson(source.text);
	const binding = checkPilotBinding(plan.binding);
	assert(binding.version===version && binding.repositorySha256===pilotRepositorySha256(repository) &&
		binding.installationId===io.config.installation && binding.clusterUid===io.config.clusterUid &&
		plan.namespaceUid===io.config.namespaceUid && plan.namespaceUid!==binding.namespaceUid &&
		plan.installer===content.installer && plan.operation===operation && plan.sha256===content.sha256 &&
		plan.scopeSha256===content.scopeSha256 && /^[a-f0-9]{40}$/u.test(plan.helmMain) &&
		Number.isSafeInteger(plan.capacityBytes) && plan.capacityBytes>0 && plan.capacityBytes<=pilotMaxBytes);
	checkPilotPaths(plan.files,plan.aliasTargets,reviewedMaterials(binding,plan.files,plan.references,plan));
	checkPrivateReview(plan,source.text,readPilotAuthority);
	const original = {...content,operation,version,namespaceUid:plan.namespaceUid,clusterUid:binding.clusterUid};
	const intent = creationIntent(original);
	if (event.state!=="reserved") assert.equal(event.intent,intent);
	if (event.state==="confirmed") {
		const audit = readPilotAuthority(operation+".creation.json",controlRoot);
		const created = originalCreation(original,intent,audit);
		assert(audit.createdAt>=item.notBefore && audit.createdAt<item.expires &&
			audit.createdAt>=plan.notBefore && audit.createdAt<plan.expires);
		const attempt = join(directory,version+".attempt");
		if (lstatSync(attempt,{throwIfNoEntry:false})) assert.equal(localSource(attempt).text,JSON.stringify({operation,version,intent}));
		assert.equal(created.uid,event.uid);
		const response = join(directory,version+".created");
		if (lstatSync(response,{throwIfNoEntry:false})) assert.deepEqual(pilotJson(localSource(response).text),created);
	}
	return {plan,source,item,intent,directory};
}

export function firstConfirmation(log:Log) {
	for (const text of log.events) {
		const event:State = pilotJson(text).event;
		if (event.state==="confirmed") return event;
	}
	throw Error();
}

// A missed merge can retarget a link or change the manifest. Inspect the
// actual reference graph at each end, never expand the approved package.
function dependencies(git:(...args:string[])=>string, id:string, plan:PilotPlan) {
	const prefix = ".secrets/prod/";
	const inputs = new Set(plan.files);
	const blobs = new Map<string,{mode:string;oid:string}>();
	for (const entry of git("ls-tree","-r","-z",id,"--","agent-infra/"+prefix).split("\0").filter(Boolean)) {
		const match = /^(\d+) blob ([a-f0-9]{40})\tagent-infra\/(.+)$/u.exec(entry);
		if (match) blobs.set(match[3]!,{mode:match[1]!,oid:match[2]!});
	}
	const resolve = (path:string) => {
		const blob = blobs.get(path);
		assert(blob);
		if (blob.mode!=="120000") return blob;
		const target = pilotAliasTarget(path,Buffer.from(git("cat-file","blob",blob.oid)));
		const resolved = blobs.get(target);
		assert(target.startsWith(prefix) && resolved && resolved.mode!=="120000");
		inputs.add(target);
		return resolved;
	};
	const manifest = resolve(prefix+"secrets.json");
	const {items} = pilotJson(git("cat-file","blob",manifest.oid));
	for (const item of Object.values(items) as {keys:Record<string,string>}[]) {
		for (const relative of Object.values(item.keys)) {
			assert(typeof relative==="string");
			inputs.add(prefix+relative);
		}
	}
	for (const name of inputs) {
		if (name.startsWith(prefix) && blobs.get(name)?.mode==="120000") resolve(name);
	}
	return inputs;
}

// A fresh object database prevents remote rewrites, grafts and local tracking
// refs from supplying the starting point or modifying the frozen checkout.
export function mainHistory(repository:string, first:PilotPlan, confirmed:PilotPlan[], reviewed:PilotPlan[]) {
	const cwd = mkdtempSync(join(tmpdir(),"pilot-main-"));
	const git = (...args:string[]) => new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(execFileSync("git",
		["--no-replace-objects",...args], {cwd,timeout:120000,stdio:["ignore","pipe","pipe"],maxBuffer:16*1024*1024,
			env:{PATH:process.env.PATH,SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK,GIT_CONFIG_NOSYSTEM:"1",
				GIT_CONFIG_GLOBAL:"/dev/null",GIT_ALLOW_PROTOCOL:"ssh",GIT_TERMINAL_PROMPT:"0",
				GIT_SSH_COMMAND:"ssh -o BatchMode=yes -o StrictHostKeyChecking=yes"}}));
	try {
		git("init","--bare","--template=","-q");
		git("-c","fetch.fsckObjects=true","fetch","--no-tags","--no-recurse-submodules",repository,"refs/heads/main:refs/heads/main");
		assert.equal(git("rev-parse","--is-shallow-repository").trim(),"false");
		const chain = git("rev-list","--first-parent","refs/heads/main").trim().split("\n").reverse();
		const start = chain.indexOf(first.binding.helmCommit);
		const onMain = (plan:PilotPlan) => {
			const index = chain.indexOf(plan.binding.helmCommit);
			return start>=0 && index>=start && chain.indexOf(plan.helmMain)>=index &&
				plan.binding.namespaceUid===first.binding.namespaceUid;
		};
		assert(onMain(first));
		const settled = new Map([[first.binding.helmCommit,first]]);
		let unresolved = 0;
		for (const plan of confirmed) {
			if (onMain(plan)) settled.set(plan.binding.helmCommit,plan);
			else unresolved++;
		}
		// A new approved inventory may introduce a file absent from the
		// predecessor. It describes that commit only, never a later edge.
		const scopes = reviewed.filter(onMain);
		const candidates = new Set<string>();
		let unrelated = 0;
		let unknown = 0;
		let scope = first;
		for (let index=start+1; index<chain.length; index++) {
			const id = chain[index]!;
			const next = settled.get(id);
			try {
				// --no-renames preserves both ends and reports mode-only changes.
				const paths = git("diff-tree","--no-renames","--name-only","-r","-z",chain[index-1]!,id,"--","agent-infra")
					.split("\0").filter(Boolean);
				const changed = paths.map(path=>path.slice("agent-infra/".length));
				const reviewedHere = scopes.filter(plan=>plan.binding.helmCommit===id);
				let relevant = changed.some(path=>path.startsWith("templates/") || scope.files.includes(path) ||
					next?.files.includes(path) || reviewedHere.some(plan=>plan.files.includes(path)));
				if (!relevant && changed.some(path=>path.startsWith(".secrets/prod/"))) {
					const before = dependencies(git,chain[index-1]!,scope);
					const after = dependencies(git,id,next??scope);
					relevant = changed.some(path=>before.has(path) || after.has(path));
				}
				if (relevant) {
					if (!next) candidates.add(id);
				} else if (paths.length) unknown++;
				else unrelated++;
			} catch { unknown++; }
			if (next) scope = next;
		}
		const newest = Math.max(...[...settled.keys()].map(id=>chain.indexOf(id)));
		return {onMain,candidates,unrelated,unknown,unresolved,afterConfirmed:(id:string)=>chain.indexOf(id)>newest};
	} finally { rmSync(cwd,{recursive:true,force:true}); }
}
