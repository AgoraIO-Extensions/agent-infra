import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { previewArtifactReader } from "../../release/preview-artifact.ts";
import { authorityText, readPilotAuthority } from "../pilot-authority.ts";
import { checkPilotWindow } from "../pilot-current.ts";
import { resolvePilotPublication } from "../pilot-release.ts";
import { pilotDigest, pilotJson, pilotKey, pilotSha256 } from "../pilot-version.ts";
import { approvalName, controlClient, controlRoot, journalName, uuid } from "./pilot-control.ts";
import { approvedVersion, checkedHistory } from "./pilot-custody.ts";

type Reader = Parameters<typeof resolvePilotPublication>[2];
const pin = () => readPilotAuthority("publication.json",controlRoot);
const positive = (n:number) => Number.isSafeInteger(n) && n>0;

// No deployment job, image plan or package access. Use the same published
// manifest bytes as the job and a separate, attempt-specific Mirror receipt.
export function publicationProof(api:Reader, afterDispatch=false) {
	const fixed=pin();
	const {workflowSha,sourceSha,tag,original,mirrorRun,mirrorAttempt}=fixed;
	assert(/^[a-f0-9]{40}$/u.test(workflowSha) && /^[a-f0-9]{40}$/u.test(sourceSha) &&
		uuid.test(original) && positive(mirrorRun) && positive(mirrorAttempt));
	checkPilotWindow(fixed.notBefore,fixed.expires);
	const branch=api.json("branches/main");
	assert(branch.name==="main" && branch.protected===true && /^[a-f0-9]{40}$/u.test(branch.commit.sha));
	if(afterDispatch)assert(["ahead","identical"].includes(api.json("compare/"+workflowSha+"..."+branch.commit.sha).status));
	else assert(branch.commit.sha===workflowSha);
	const {release,images}=resolvePilotPublication(tag,workflowSha,api);
	const {repository,releaseRun,attempt}=release.source;
	assert(release.source.sha===sourceSha && images.length===12);
	const file="deploy/ack/pilot-selection.json";
	const blob=api.json("contents/"+file+"?ref="+sourceSha);
	const raw=Buffer.from(blob.content,"base64");
	assert(blob.type==="file" && blob.path===file && blob.encoding==="base64" &&
		blob.size===raw.length && blob.size>0 && blob.size<256);
	const {version,sha256}=pilotJson(raw.toString());
	pilotKey(version);
	assert(pilotSha256.test(sha256) && raw.toString().replace(/\n$/u,"")===JSON.stringify({version,sha256}));
	const path="actions/runs/"+mirrorRun;
	const run=api.json(path);
	const mirror=api.json("actions/workflows/mirror-images.yml");
	const automatic=run.event==="workflow_run";
	const title=automatic ? "workflow_run | mirror-images | main | "+releaseRun :
		"workflow_dispatch | mirror-images | main | "+releaseRun+" | "+attempt;
	assert(mirror.path===".github/workflows/mirror-images.yml" && positive(mirror.id) && mirror.id===run.workflow_id &&
		run.id===mirrorRun && run.run_attempt===mirrorAttempt && run.head_branch==="main" &&
		run.repository?.full_name===repository && run.head_repository?.full_name===repository &&
		[mirror.path,mirror.path+"@main",mirror.path+"@refs/heads/main"].includes(run.path) &&
		(automatic || run.event==="workflow_dispatch") && run.display_title===title &&
		run.status==="completed" && run.conclusion==="success" && /^[a-f0-9]{40}$/u.test(run.head_sha) &&
		["identical","ahead"].includes(api.json("compare/"+run.head_sha+"..."+workflowSha).status));
	const listing=api.json(path+"/attempts/"+mirrorAttempt+"/jobs?per_page=100");
	const [job]=listing.jobs;
	assert(listing.total_count===1 && listing.jobs.length===1 && positive(job.id) && job.run_id===mirrorRun &&
		job.run_attempt===mirrorAttempt && job.head_sha===run.head_sha && job.status==="completed" && job.conclusion==="success" &&
		job.name===(automatic?"mirror publication "+releaseRun+" attempt "+attempt:"mirror"));
	const text=api.read(mirrorRun,"mirror-receipt-"+mirrorAttempt,"mirror-receipt.json");
	assert(text);
	const receipt=pilotJson(text);
	const proof=receipt.receiverRuntime;
	assert(receipt.schemaVersion===1 && receipt.status==="passed" && !Object.hasOwn(receipt,"previewSlot") &&
		receipt.sourceSha===sourceSha && proof.platform==="linux/amd64" && pilotSha256.test(proof.prefixSha256) &&
		proof.publication.run===String(releaseRun) && proof.publication.attempt===String(attempt) &&
		Array.isArray(receipt.images) && receipt.images.length===images.length);
	const expected=new Map(images.map(image=>[image.name,image.digest]));
	for(const image of receipt.images)assert(["copied","present"].includes(image.status) &&
		expected.get(image.name)===image.digest && expected.delete(image.name));
	assert(!expected.size && isDeepStrictEqual(api.json(path),run) && isDeepStrictEqual(pin(),fixed) &&
		isDeepStrictEqual(api.json("branches/main"),branch));
	checkPilotWindow(fixed.notBefore,fixed.expires);
	return {original,workflowSha,sourceSha,tag,mirrorRun,mirrorAttempt,selection:{version,sha256},prefixSha256:proof.prefixSha256 as string,
		releaseSha256:pilotDigest(JSON.stringify(release)),mirrorSha256:pilotDigest(text)};
}

export function beforeDispatch(io:ReturnType<typeof controlClient>,api:Reader) {
	assert(io.role==="writer" || io.role==="installer");
	io.isolation();
	const proof=publicationProof(api);
	const {original,sourceSha,selection}=proof;
	const first=io.read(approvalName);
	const history=io.read(journalName);
	const version=approvedVersion(first,original);
	const entry=checkedHistory(history).versions.get(selection.version);
	assert(version.state==="approved" && version.version===selection.version && version.content &&
		version.content.installer===io.config.subjects.writer && version.content.sha256===selection.sha256 &&
		version.content.prefixSha256===proof.prefixSha256 && entry?.state==="confirmed" && entry.uid && entry.operation===original);
	const {scope}=version.content;
	assert(!("sourceSha" in scope) || scope.sourceSha===sourceSha);
	assert(isDeepStrictEqual(first,io.read(approvalName)) && isDeepStrictEqual(history,io.read(journalName)));
	checkPilotWindow(version.notBefore,version.expires);
	return {...proof,approvalHash:pilotDigest(JSON.stringify(version))};
}

if(import.meta.main) {
	try {
		assert(process.argv.length===2 && !process.execArgv.length);
		const io=controlClient("writer");
		const api=previewArtifactReader({PATH:"/usr/local/bin:/usr/bin:/bin",HOME:"/nonexistent"},
			authorityText("github",controlRoot).trim(),pin().directory);
		const {releaseSha256,mirrorSha256}=beforeDispatch(io,api);
		console.info(JSON.stringify({status:"PILOT_PUBLICATION_VERIFIED",releaseSha256,mirrorSha256}));
	} catch {console.error("PILOT_PUBLICATION_UNCONFIRMED");process.exitCode=1;}
}
