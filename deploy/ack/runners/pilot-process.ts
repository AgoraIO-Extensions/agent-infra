// Run only in the dedicated, pinned pilot image. Expose public request
// metadata to the installation owner, never the job environment or a key.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const program="deploy/ack/pilot-deploy.ts";
const node="/home/runner/externals/node24/bin/node";
const read=(path:string)=>readFileSync(path,"utf8");
const digest=(file:string)=>createHash("sha256").update(readFileSync(file)).digest("hex");
function processInfo(id:string) {
	const root="/proc/"+id;
	const status=read(root+"/status");
	const real=/^Uid:\s+(\d+)\s+\1\s+\1\s+\1$/mu.exec(status);
	const groups=/^Groups:\s*(.*)$/mu.exec(status);
	assert(real && groups);
	return {root,uid:Number(real[1]),groups:groups[1]!.trim().split(/\s+/u).map(Number),
		command:read(root+"/cmdline").split("\0").filter(Boolean)};
}

export function inspectPilotProcess() {
	const processes=readdirSync("/proc").filter(id=>/^\d+$/u.test(id) && Number(id)!==process.pid).map(processInfo);
	const found=processes.filter(p=>p.command.length===2 && p.command[0]===node && p.command[1]===program);
	assert(found.length===1);
	const owner=found[0]!;
	const root=owner.root;
	const pid=Number(root.split("/").at(-1));
	const start=read(root+"/stat").split(") ")[1]!.split(" ")[19]!;
	assert(owner.uid>0 && /^\d+$/u.test(start) && readlinkSync(root+"/exe")===node);
	const processId=pid+"-"+start;
	const readerGid=statSync(root).gid;
	assert(pid===1 && owner.uid===1002);
	const matching=processes.filter(p=>p.uid===owner.uid || p.groups.includes(readerGid));
	assert(matching.length===1 && matching[0]===owner && readerGid>0);
	const handles=readdirSync(root+"/fd").filter(fd=>/^\d+$/u.test(fd) &&
		readlinkSync(root+"/fd/"+fd).endsWith("/pilot-public-request (deleted)"));
	assert(handles.length===1);
	const receipt=JSON.parse(read(root+"/fd/"+handles[0]));
	assert(receipt.pid===pid && ["request","received"].includes(receipt.state));
	const programSha256=digest(join(root,"cwd",program));
	assert(read(root+"/stat").split(") ")[1]!.split(" ")[19]===start);
	return {pid,processId,program,programSha256,readerGid,csr:receipt.csr,
		materialReaders:[processId],credentialReaders:receipt.state==="request"?[processId]:[],
		sharedMounts:read(root+"/mountinfo").split("\n").filter(row=>row.includes(" shared:") &&
			/\/(?:home\/runner\/_work|run\/pilot-observation|etc\/agent-infra)\b/u.test(row)).map(()=>"shared")};
}

if (import.meta.main) {
	try {
		assert(process.argv.length===2);
		console.info(JSON.stringify(inspectPilotProcess()));
	} catch { console.error("PILOT_PROCESS_UNVERIFIED");process.exitCode=1; }
}
