import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fstatSync, readSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { checkPilotWindow } from "../pilot-current.ts";
import { pilotDigest } from "../pilot-version.ts";
import { canonical, exact, issuers, managedGrant, signedBody, type Grant, type Issuer } from "./pilot-initial-auth.ts";
import { commitment } from "./pilot-origin.ts";
import type { InitialRequest } from "./pilot-initial-run.ts";

const limit=16*1024*1024;
const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const pause=new Int32Array(new SharedArrayBuffer(4));

// A single outstanding framed request on the inherited anonymous socket.
// Keep the exchange synchronous at the two existing last-before-write checks.
function exchange(request:object) {
	const until=performance.now()+15000;
	function transfer(buffer:Buffer,write=false) {
		for(let offset=0;offset<buffer.length;) {
			assert(performance.now()<until);
			try {
				const n=write ? writeSync(3,buffer,offset,buffer.length-offset) : readSync(3,buffer,offset,buffer.length-offset,null);
				assert(n>0);
				offset+=n;
			} catch (error) {
				if((error as NodeJS.ErrnoException).code!=="EAGAIN")throw error;
				Atomics.wait(pause,0,0,2);
			}
		}
	}
	const bytes=Buffer.from(JSON.stringify(request));
	const size=Buffer.alloc(4);
	size.writeUInt32BE(bytes.length);
	transfer(Buffer.concat([size,bytes]),true);
	transfer(size);
	const count=size.readUInt32BE();
	assert(count>0 && count<=limit);
	const data=Buffer.alloc(count);
	transfer(data);
	try {
		readSync(3,Buffer.alloc(1));
		throw Error("extra or interrupted frame");
	} catch (error) {
		if((error as NodeJS.ErrnoException).code!=="EAGAIN")throw error;
	}
	return canonical(decoder.decode(data));
}

export type Originals=Record<Issuer,any>;
export class InitialChannel {
	readonly grant:Grant;
	readonly grantSha256:string;
	readonly originals:Originals;
	readonly started:number;
	readonly request:InitialRequest;
	readonly consumer:"client"|"offline";
	readonly #pipe:Socket;
	#deadline=Infinity;
	#prior="";
	constructor(input:InitialRequest,consumer:"client"|"offline",started=Date.now()) {
		assert(fstatSync(3).isSocket());
		assert(Number.isSafeInteger(started) && started<=Date.now());
		this.started=started;
		this.request=input;
		this.consumer=consumer;
		const {grant,rawSha256}=managedGrant(input);
		this.grant=grant;
		this.grantSha256=rawSha256;
		this.#pipe=new Socket({fd:3,readable:true,writable:true}).pause().unref();
		try { this.originals=this.#query("open",""); }
		catch(error) { this.close();throw error; }
	}
	close() { this.#pipe.destroy(); }
	get deadline() {return Math.min(this.grant.expires,this.#deadline);}
	restrictUntil(end:number) {
		assert(Number.isSafeInteger(end));
		this.#deadline=Math.min(this.#deadline,end);
	}
	current() {
		assert(managedGrant(this.request).rawSha256===this.grantSha256);
		checkPilotWindow(this.grant.notBefore,this.deadline);
	}
	refresh(phase:"verify"|"seal"|"send"|"completed",operation="") {
		this.current();
		this.#query(phase,operation);
		this.current();
	}
	#query(phase:string,operation:string) {
		const {grant}=this;
		const request={...this.request,process:this.consumer,role:grant.role,grantSha256:this.grantSha256,
			sequence:grant.sequence,started:this.started,phase,operation,previous:this.#prior,
			nonce:randomBytes(32).toString("hex"),at:Date.now()};
		const responses=exchange(request);
		exact(Object.keys(responses).sort(),[...issuers].sort());
		const records={} as Originals;
		const hashes=[];
		for(const issuer of issuers) {
			const verified=signedBody(responses[issuer],grant.issuers[issuer]);
			const {issuedAt,expires,raw}=verified;
			const coverage=issuer==="audit"?{coverage:{from:this.started,through:issuedAt,sequence:grant.sequence,changes:[]}}:{};
			exact(verified,{request,issuer,issuedAt,expires,raw,...coverage});
			assert(issuedAt>=request.at);
			checkPilotWindow(issuedAt,expires);
			this.restrictUntil(expires);
			hashes.push(pilotDigest(raw));
			records[issuer]=canonical(raw);
		}
		// The current, independently authorized head is checked on every read,
		// including signed but obsolete responses carrying a fresh challenge.
		assert(commitment(hashes)===grant.stateSha256);
		this.#prior=commitment(request);
		return records;
	}
}
