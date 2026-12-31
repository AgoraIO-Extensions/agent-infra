// Parent input is only a continuity check, never the grant or a verification key.
import assert from "node:assert/strict";
import { fstatSync, readSync } from "node:fs";
import { uuid } from "./pilot-control.ts";
import { canonical, exact } from "./pilot-initial-auth.ts";
import { initialCaller } from "./pilot-initial-run.ts";
import { runInitialCommand } from "./pilot-initial-source.ts";

if (import.meta.main) {
	try {
		initialCaller();
		const change=process.argv[2];
		assert(change && uuid.test(change) && process.argv.length===3 && fstatSync(0).isSocket());
		const bytes=Buffer.alloc(513);
		let count=0;
		while(count<bytes.length) {
			const n=readSync(0,bytes,count,bytes.length-count,null);
			if(!n)break;
			count+=n;
		}
		assert(count>0 && count<bytes.length);
		const message=canonical(bytes.subarray(0,count).toString("utf8"));
		const {started,grantSha256}=message;
		exact(message,{started,grantSha256});
		console.info(await runInitialCommand({action:"prepare",change},{started,grantSha256}));
	} catch(error) {
		console.error(error instanceof Error && error.message==="PILOT_INITIAL_PROPOSAL_UNKNOWN" ?
			error.message : "PILOT_INITIAL_AUTHORITY_UNAVAILABLE");
		process.exitCode=1;
	}
}
