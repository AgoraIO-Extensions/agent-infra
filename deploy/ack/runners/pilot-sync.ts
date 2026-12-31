import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { authorityText, controlEntry, controlFilePath, readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest, pilotJson, pilotSelection } from "../pilot-version.ts";
import { installationRepository } from "./installation-repository.ts";
import { controlClient, controlRoot } from "./pilot-control.ts";
import { witnessedCreation } from "./pilot-custody.ts";
import { firstConfirmation, historyFile, mainHistory, originalLog, originalPlan } from "./pilot-main-history.ts";
import { localSource, pilotRegistration, type State } from "./pilot-registration.ts";
import { selectionDigest } from "./pilot-version-check.ts";

const report = {status:"arguments", candidates:0, unrelated:0, impactUnknown:0, historyUnknown:0,
	observedOnly:0, handedOff:false, submitCalls:0, confirmed:0, reused:0};

function handoff(rows:object[]) {
	try {
		const stat = fstatSync(3);
		assert(stat.isFIFO() || stat.isSocket());
		for (const row of rows) {
			const bytes = Buffer.from(JSON.stringify(row)+"\n");
			assert.equal(writeSync(3,bytes),bytes.length);
		}
		return true;
	} catch { return false; }
}

function pinDirectory(path:string, privateRoot=false) {
	const stat = lstatSync(path,{bigint:true});
	assert(stat.isDirectory() && realpathSync(path)===path);
	if (privateRoot) assert(Number(stat.uid)===process.getuid?.() && (stat.mode&0o7777n)===0o700n);
	return () => {
		const current = lstatSync(path,{bigint:true});
		assert(realpathSync(path)===path && current.dev===stat.dev && current.ino===stat.ino &&
			current.uid===stat.uid && current.mode===stat.mode);
	};
}

// flock belongs to the open description inherited by Python. Prove that
// exclusion survives helper exit using an independent open of the same inode.
function exclusive(fd:number) {
	const path = controlFilePath("control.json");
	const original = fstatSync(fd,{bigint:true});
	const lock = (file:number) => spawnSync("/usr/bin/python3",["-I","-S","-c",
		"import fcntl,sys\ntry: fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(73)"],
		{env:{},stdio:["ignore","ignore","ignore",file],timeout:5000}).status;
	assert.equal(lock(fd),0);
	const other = openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
	try {
		assert.deepEqual(fstatSync(other,{bigint:true}),original);
		assert.equal(lock(other),73);
	} finally { closeSync(other); }
	return () => {
		const stat = fstatSync(fd,{bigint:true});
		assert(stat.ctimeNs===original.ctimeNs && stat.nlink===1n && stat.ino===original.ino && stat.dev===original.dev);
		const named = lstatSync(controlFilePath("control.json"),{bigint:true});
		assert(named.ino===stat.ino && named.dev===stat.dev);
	};
}

function application(app:string) {
	const sha = execFileSync("git",["--no-replace-objects","-C",app,"rev-parse","--verify","HEAD"],
		{env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",GIT_ALLOW_PROTOCOL:"",GIT_NO_LAZY_FETCH:"1"},
			stdio:"pipe",timeout:10000,encoding:"utf8"}).trim();
	return {sha,selection:pilotSelection(app,sha)};
}

function protectedSelection(app:string, sha:string, baseline:string, selection:ReturnType<typeof pilotSelection>) {
	assert.deepEqual(pilotSelection(app,sha,baseline),selection);
	const api = previewArtifactReader({PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/nonexistent"},
		authorityText("github",controlRoot).trim());
	const branch = api.json("branches/main");
	assert(branch.name==="main" && branch.protected===true && /^[a-f0-9]{40}$/u.test(branch.commit.sha));
	for (const [from,to] of [[sha,baseline],[baseline,branch.commit.sha]]) {
		if (from===to) continue;
		assert(["ahead","identical"].includes(api.json("compare/"+from+"..."+to).status));
	}
	const file = "deploy/ack/pilot-selection.json";
	const blob = api.json("contents/"+file+"?ref="+sha);
	const bytes = Buffer.from(blob.content,"base64");
	assert(blob.type==="file" && blob.path===file && blob.encoding==="base64" && bytes.length===blob.size &&
		bytes.toString().replace(/\n$/u,"")===JSON.stringify(selection));
	assert.deepEqual(api.json("branches/main"),branch);
}

async function reconcile(root:string, records:string, fd:number) {
	report.status="control";
	const io = controlClient("writer");
	io.isolation();
	const repository = installationRepository(root);
	const fixed = [pinDirectory(records,true),pinDirectory(root),repository.requireUnchanged];
	report.status="history";
	const initial = originalLog(io,records);
	report.status="no-start";
	const first = firstConfirmation(initial);
	const resolve = (event:State) => originalPlan(io,initial,records,repository.repository,event);
	const anchor = resolve(first);
	const later = [];
	const reviewed = [];
	for (const entry of initial.versions.values()) {
		if (entry.state==="void" || entry.operation===first.operation) continue;
		try {
			const {item,plan} = resolve(entry);
			if (entry.state==="confirmed") later.push(plan);
			else if (item.state==="approved") reviewed.push(plan);
		} catch {
			// An unapproved reservation has no final plan yet.
			if (entry.state==="confirmed") report.historyUnknown++;
		}
	}
	report.status="main-history";
	const scan = mainHistory(repository.repository,anchor.plan,later,reviewed);
	report.historyUnknown+=scan.unresolved;
	report.impactUnknown=scan.unknown;
	report.unrelated=scan.unrelated;
	report.candidates=report.observedOnly=scan.candidates.size;
	const {repositorySha256,installationId} = anchor.plan.binding;
	report.handedOff=handoff([...scan.candidates].map(helmCommit=>({repositorySha256,installationId,helmCommit})));

	report.status="exclusive";
	fixed.push(exclusive(fd));
	report.status="witness";
	const log = originalLog(io,records);
	log.aligned();
	assert.deepEqual(log.events,initial.events);
	assert.deepEqual(log.approvals,initial.approvals);
	report.status="selection";
	const app = process.env.AGENT_INFRA_SOURCE_WORKTREE;
	assert(app);
	fixed.push(pinDirectory(app));
	const {sha,selection} = application(app);
	const {version,sha256} = selection;
	report.status="approval";
	const entry = log.versions.get(version);
	assert(entry && entry.state!=="void");
	const {operation} = entry;
	const {plan,item,source,intent,directory} = originalPlan(io,log,records,repository.repository,entry);
	const content = item.content;
	assert(item.state==="approved" && content && content.sha256===sha256);
	checkPilotWindow(item.notBefore,item.expires);
	assert(!("sourceSha" in content.scope) || content.scope.sourceSha===sha);
	report.status="source";
	assert(scan.onMain(plan));
	const commit = plan.binding.helmCommit;
	if (entry.state!=="confirmed") {
		assert(scan.candidates.has(commit));
		if (entry.state==="reserved") assert(scan.afterConfirmed(commit) && report.historyUnknown===0);
		report.observedOnly--;
	}
	fixed.push(pinDirectory(directory,true),source.requireUnchanged,anchor.source.requireUnchanged);
	const check = () => {
		for (const verify of fixed) verify();
		checkPilotWindow(item.notBefore,item.expires);
	};
	// A pinned directory can still switch HEAD. Re-read the selected blob
	// against this invocation's original commit after external calls.
	const checkSelected = () => {
		try { assert.deepEqual(pilotSelection(app,sha),selection); }
		catch (error) { report.status="selection"; throw error; }
		check();
	};
	if (entry.state!=="reserved") protectedSelection(app,sha,sha,selection);
	if (entry.state==="confirmed") {
		report.status="reuse";
		log.aligned();
		checkSelected();
		report.reused++;
		report.status="reused";
		return;
	}
	let current = log;
	const run = (action:string) => {
		current.aligned();
		checkSelected();
		report.status=action;
		if (action==="submit") report.submitCalls++;
		const child = spawnSync(process.execPath,[join(import.meta.dirname,"install.ts"),"pilot-"+action,"--deployment-root",root],
			{env:{...process.env,PILOT_INPUT_PLAN:source.path},encoding:"utf8",stdio:"pipe"});
		checkSelected();
		return child;
	};
	const received = (child:ReturnType<typeof run>, expected:string) =>
		child.status===0 && child.stdout===expected+"\n";
	const witness = async (state:State["state"],until:number) => {
		report.status="witness-"+state;
		const sequence = current.events.length+1;
		const local = localSource(historyFile(records,sequence));
		const next = {sequence,sha256:pilotDigest(local.text)};
		const event = pilotJson(local.text).event;
		assert(event.operation===operation && event.version===version && event.intent===intent && event.state===state);
		fixed.push(local.requireUnchanged);
		for (;;) {
			check();
			assert(Date.now()<until);
			const projected = readPilotAuthority("witness.json");
			if (isDeepStrictEqual(projected,next)) break;
			assert.deepEqual(projected,current.location.tip);
			await delay(500);
		}
		const updated = originalLog(io,records);
		updated.aligned();
		assert.deepEqual(updated.location.tip,next);
		assert.deepEqual(updated.approvals,log.approvals);
		assert.deepEqual(updated.versions.get(version),event);
		current=updated;
	};
	let submitUnknown = false;
	const digest = join(directory,version+".sha256");
	if (entry.state==="reserved") {
		report.status="inventory";
		const inventory = readPilotAuthority(operation+".inventory.json",controlRoot);
		const {sha256:whole,scopeSha256,...original} = plan;
		assert(inventory.root===root && whole===sha256);
		assert.deepEqual(inventory.plan,original);
		const release = readPilotAuthority(operation+".selection.json");
		const permit = readPilotAuthority(operation+".pilot-create.json");
		const baseline = release.approvedMainSha;
		const validate = () => {
			report.status="create-approval";
			checkPilotWindow(plan.notBefore,plan.expires);
			check();
			assert.deepEqual(release,{operation,approvedAppSha:sha,approvedMainSha:baseline,version,sha256});
			assert(permit.approvedAppSha===sha && permit.approvedMainSha===baseline);
			for (const action of ["pilot-intent","pilot-submit"]) {
				const permission = item.permissions.find(p=>p.role==="writer" && p.action===action);
				assert.deepEqual(permission?.records,{plan:content.planSha256,permit:pilotDigest(JSON.stringify(permit))});
			}
			protectedSelection(app,sha,baseline,selection);
			assert.deepEqual(readPilotAuthority(operation+".inventory.json",controlRoot),inventory);
			assert.deepEqual(readPilotAuthority(operation+".selection.json"),release);
			assert.deepEqual(readPilotAuthority(operation+".pilot-create.json"),permit);
			assert(!lstatSync(join(directory,version+".attempt"),{throwIfNoEntry:false}) &&
				!lstatSync(join(directory,version+".created"),{throwIfNoEntry:false}) &&
				!lstatSync(controlEntry(operation+".creation.json"),{throwIfNoEntry:false}));
		};
		validate();
		pilotRegistration(records,version,operation,()=>readPilotAuthority("witness.json")).requireReserved("verify",
			{plan:content.planSha256,selection:selectionDigest(release),approval:scopeSha256});
		if (!lstatSync(digest,{throwIfNoEntry:false})) assert(received(run("prepare"),"PILOT_INPUT_PREPARED"));
		report.status="prepared-digest";
		const prepared = localSource(digest);
		assert.equal(prepared.text,sha256);
		fixed.push(prepared.requireUnchanged);
		validate();
		assert(received(run("intent"),"PILOT_INPUT_AWAITING_WITNESS"));
		await witness("submitted",Math.min(plan.expires,item.expires));
		validate();
		// No resumable ticket. Only this straight-line continuation can send.
		const result = run("submit");
		if (!received(result,"PILOT_INPUT_AWAITING_AUDIT")) {
			// The installer deliberately collapses failures at/after requireTip
			// into UNKNOWN. Only original evidence may resolve that outcome.
			const failed = result.status===1 && result.stdout==="";
			report.status = failed && result.stderr==="RUNNER_INSTALL_PILOT_INPUT_INVALID\n"
				? "submit-rejected" : "submit-unverified";
			assert(failed && result.stderr==="RUNNER_INSTALL_PILOT_RESULT_UNKNOWN\n");
			submitUnknown = true;
		}
	}
	if (entry.state!=="observed") {
		report.status="attempt-unknown";
		assert.equal(localSource(join(directory,version+".attempt")).text,JSON.stringify({operation,version,intent}));
		report.status=submitUnknown ? "submit-unknown" : "audit";
		witnessedCreation(io,item,intent);
		assert(received(run("observe"),"PILOT_INPUT_AWAITING_WITNESS"));
		await witness("observed",item.expires);
	}
	assert(received(run("confirm"),"PILOT_INPUT_AWAITING_WITNESS"));
	await witness("confirmed",item.expires);
	const final = current.versions.get(version)!;
	assert(final.state==="confirmed" && final.uid===witnessedCreation(io,item,intent).uid);
	current.aligned();
	checkSelected();
	report.confirmed++;
	report.status="confirmed";
}

if (import.meta.main) {
	try {
		const [action,key,root,option,records] = process.argv.slice(2);
		assert(process.argv.length===7 && action==="reconcile" && key==="--deployment-root" && root && option==="--records" && records);
		report.status="control";
		const fd = openSync(controlFilePath("control.json"),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
		try { await reconcile(root,records,fd); } finally { closeSync(fd); }
	} catch { process.exitCode=1; }
	console.info(JSON.stringify(report));
}
